import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, type Page } from '@playwright/test';
import { RuntimeStore } from '@turnstone/core-runtime';
import { addBot, answers, approve, button, message, newThread, send, test } from './desktop.js';
import { decide, importKey, services } from './providers.js';

async function startDemo(page: Page) {
  await addBot(page, '外部 Bot', 'openai');
  await addBot(page, '操作性担当');
  await addBot(page, '復旧担当');
  await addBot(page, 'まとめ役');
  const threadId = await newThread(page);
  await message(page).fill('未送信の下書き');
  await button(page, '並列委任デモ').click();
  await expect(page.getByRole('dialog')).toContainText('ローカルのみ · 操作性担当 と 復旧担当');
  await approve(page);
  await expect(message(page)).toHaveValue('未送信の下書き');
  const tree = page.getByRole('complementary');
  const parent = tree.locator('> ol > li');
  const generation = parent.getByRole('list', { name: '第 1 世代' });
  const children = generation.getByRole('listitem');
  await expect(parent.getByText('waiting_for_child')).toBeVisible();
  await expect(children).toHaveText([/操作性担当.*usability.*running/, /復旧担当.*recovery.*running/]);
  await expect(answers(page)).toHaveCount(0);
  return {
    parent, children,
    snapshot: () => page.evaluate(threadId => window.turnstone!.getThread({ threadId }), threadId),
  };
}

test('parallel siblings finish out of order and join once in the live tree and after reload', async ({ page }) => {
  const { parent, children, snapshot } = await startDemo(page);
  const pending = await snapshot();
  const parentRunId = pending.runs[0]!.id;
  expect(pending.runs.map(run => run.status)).toEqual(['waiting_for_child', 'running', 'running']);
  expect(pending.delegations).toMatchObject([
    { parentRunId, generation: 1, ordinal: 0, childRunId: pending.runs[1]!.id },
    { parentRunId, generation: 1, ordinal: 1, childRunId: pending.runs[2]!.id },
  ]);
  await expect(parent.getByText('1 / 2 完了')).toBeVisible();
  await expect(children).toHaveText([/操作性担当.*running/, /復旧担当.*completed/]);
  await expect(parent.getByText('waiting_for_child')).toBeVisible();
  await expect(answers(page)).toHaveCount(0);
  await expect(parent.getByText('completed')).toHaveCount(3);
  const final = await snapshot();
  const result = ['レビュー結果', ...final.runs.slice(1).map(run => run.result)].join('\n');
  expect(result).toMatch(/操作性：.*\n復旧性：/);
  expect(final.messages).toMatchObject([
    { runId: parentRunId, role: 'user' }, { runId: parentRunId, role: 'assistant', content: result },
  ]);
  await expect(answers(page)).toHaveText([result]);
  await expect(page.getByRole('log').getByRole('article')).toHaveCount(2);
  await page.reload();
  await button(page, 'まとめ役').click();
  await expect(children).toHaveText([/操作性担当.*completed/, /復旧担当.*completed/]);
  await expect(answers(page)).toHaveText([result]);
  expect((await snapshot()).messages).toEqual(final.messages);
});

test('stopping a sibling closes the group without publishing an answer', async ({ page }) => {
  const { parent, children, snapshot } = await startDemo(page);
  await children.first().getByRole('button', { name: '停止' }).click();
  await expect(parent.getByText('failed', { exact: true })).toBeVisible();
  await expect(parent.getByText('canceled')).toHaveCount(2);
  await expect(answers(page)).toHaveCount(0);
  expect((await snapshot()).runs.map(run => run.status)).toEqual(['failed', 'cancelled', 'cancelled']);
});

const childQuarantine = test.extend({
  profile: async ({ profile }, use) => {
    await mkdir(join(profile, 'runtime'));
    const store = new RuntimeStore(join(profile, 'runtime/runtime.sqlite'));
    try {
      const mock = { provider: 'mock', model: 'mock', instructions: '' } as const;
      const parent = store.createBot('parent', { ...mock, name: 'Parent' });
      const child = store.createBot('child', { ...mock, name: 'Child' });
      const thread = store.createThread('thread', { botId: parent.id });
      store.startRun('root', { threadId: thread.id, prompt: 'Parent task' });
      store.delegate(store.claim('parent')!, { stepKey: 'review', childBotId: child.id, prompt: 'Child task' });
      store.fail(store.claim('child')!, 'poison_pill_quarantined');
      store.reconcile();
    } finally {
      store.close();
    }
    await use(profile);
  },
});

childQuarantine('a quarantined child opens its own draft, never a request to the parent', async ({ page }) => {
  await message(page).fill('Keep the parent draft');
  await button(page, '見直して再送信').click();
  await expect(button(page, 'Child')).toHaveAttribute('aria-pressed', 'true');
  await expect(message(page)).toHaveValue('Child task');
  await expect(page.getByRole('article')).toHaveCount(0);
  await send(page, 'Revised child task');
  await expect(answers(page)).toHaveText(['Revised child task']);
  await button(page, 'Parent').click();
  await expect(message(page)).toHaveValue('Keep the parent draft');
  await expect(page.getByText('隔離済み')).toBeVisible();
  await expect(answers(page)).toHaveCount(0);
});

test('three crashed attempts quarantine the run until a revised request is approved', async ({ app, page }) => {
  test.setTimeout(160_000);
  const native = await services(app);
  await importKey(page, native, 'openai');
  await addBot(page, 'Writer', 'openai');
  const threadId = await newThread(page);
  const snapshot = () => page.evaluate(threadId => window.turnstone!.getThread({ threadId }), threadId);
  const prompt = 'この変更の要点をまとめてください。';
  await send(page, prompt);
  const original = (await snapshot()).runs[0]!;
  // Stop each real Core at the native approval boundary, before any provider output.
  for (const attempt of [1, 2, 3]) {
    await expect.poll(() => native.evaluate(state => state.prompt), { timeout: 45_000 })
      .toContain(original.id + ' · 試行 ' + attempt);
    const pids = await app.evaluate(() =>
      (globalThis as typeof globalThis & { observed: { pids: number[] } }).observed.pids);
    expect(pids).toHaveLength(attempt);
    process.kill(pids[attempt - 1]!, 'SIGKILL');
  }
  const tree = page.getByRole('complementary');
  await expect(tree.getByText('隔離済み')).toBeVisible({ timeout: 45_000 });
  await expect(tree.getByRole('button', { name: '停止' })).toHaveCount(0);
  const quarantined = await snapshot();
  expect(quarantined.runs).toMatchObject([{
    id: original.id, attempt: 3, status: 'failed', errorCode: 'poison_pill_quarantined',
  }]);
  await page.reload();
  await button(page, '見直して再送信').click();
  await expect(message(page)).toBeFocused();
  await expect(message(page)).toHaveValue(prompt);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  expect((await snapshot()).runs).toEqual(quarantined.runs);
  expect(await native.evaluate(state => state.inputs)).toEqual([]);
  const revised = prompt + ' 3 行以内で。';
  await message(page).fill(revised);
  await button(page, '依頼を確認').click();
  await expect(page.getByRole('dialog')).toContainText(revised);
  await approve(page);
  await decide(native, '試行 1', true);
  await expect(answers(page)).toHaveText(['Answer 1']);
  await expect(tree.getByText('隔離済み')).toBeVisible();
  await expect(tree.getByText('completed')).toBeVisible();
  const after = await snapshot();
  expect(after.runs).toMatchObject([quarantined.runs[0]!, { prompt: revised, status: 'succeeded' }]);
  expect(after.runs[1]!.id).not.toBe(original.id);
  expect(await native.evaluate(state => state.inputs.map(input => input.at(-1)?.content))).toEqual([revised]);
});
