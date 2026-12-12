import { expect, type ElectronApplication, type Page } from '@playwright/test';
import { addBot, answers, approve, button, message, newThread, send, test } from './desktop.js';
import { decide, importKey, services } from './providers.js';

async function workspace(app: ElectronApplication, page: Page) {
  const native = await services(app);
  await importKey(page, native, 'openai');
  await importKey(page, native, 'github');
  await addBot(page, 'Child', 'openai');
  await addBot(page, 'Parent', 'openai');
  const threadId = await newThread(page);
  const snapshot = () => page.evaluate(threadId => window.turnstone!.getThread({ threadId }), threadId);
  return { native, threadId, snapshot };
}

async function schedule(page: Page) {
  await button(page, '定期実行').click();
  await page.getByLabel('リポジトリ').fill('acme/demo');
  await page.getByLabel('委任先').selectOption({ label: 'Child' });
  await page.getByLabel('間隔（分）').fill('15');
  await button(page, '監視を設定').click();
  await expect(page.getByRole('dialog')).toContainText('acme/demo · 15 分ごとに Child に調査を委任');
  await approve(page);
  await expect(page.getByText(/15 分ごと · 次回/)).toBeVisible();
  await button(page, 'チャット').click();
  const tree = page.getByRole('complementary');
  const parent = tree.locator('> ol > li').filter({ hasText: 'Restore SSE' });
  const child = parent.getByRole('listitem');
  await expect(parent.getByText('Parent', { exact: true })).toBeVisible();
  await expect(parent.getByText('waiting_for_child')).toBeVisible();
  await expect(child.getByText('Child', { exact: true })).toBeVisible();
  await expect(child.getByText('review', { exact: true })).toBeVisible();
  await expect(child.getByText('running')).toBeVisible();
  return { parent, child };
}

test('cancel and deny both prevent model calls; approval is per run', async ({ page, app }) => {
  const { native, snapshot } = await workspace(app, page);
  await message(page).fill('Do not send');
  await button(page, '依頼を確認').click();
  await expect(page.getByRole('dialog')).toContainText('この操作だけを承認');
  await button(page, 'キャンセル').click();
  await expect(message(page)).toHaveValue('Do not send');
  expect((await snapshot()).runs).toHaveLength(0);
  await send(page, 'Decline this run');
  await decide(native, 'OpenAI API に送信しますか？', false);
  await expect(page.getByText('approval_denied')).toBeVisible();
  expect(await native.evaluate(state => state.inputs)).toEqual([]);
  await expect(answers(page)).toHaveCount(0);
  await send(page, 'Approve the next run');
  await decide(native, 'この 1 回だけ許可', true);
  await expect(answers(page)).toHaveText(['Answer 1']);
});

test('routine isolates both requests and delivers only the parent once, even on rescan', async ({ page, app }) => {
  const { native, snapshot } = await workspace(app, page);
  await send(page, 'Unrelated previous prompt');
  await decide(native, 'OpenAI API に送信しますか？', true);
  await expect(answers(page)).toHaveText(['Answer 1']);
  const { parent, child } = await schedule(page);
  const log = page.getByRole('log');
  const checkOrigins = async () => {
    await expect(log.locator('article.user > div')).toHaveText(['Unrelated previous prompt']);
    await expect(log.getByText('あなた', { exact: true })).toHaveCount(1);
    await expect(log.getByText('定期巡回', { exact: true })).toBeVisible();
    await expect(log.getByText(/Restore SSE from cursor/)).toBeHidden();
  };
  await checkOrigins();
  await log.getByText('自動生成された指示を表示').click();
  await expect(log.getByText(/Restore SSE from cursor/)).toBeVisible();
  const pending = await snapshot();
  expect(pending.delegations).toHaveLength(1);
  const { parentRunId, childRunId } = pending.delegations[0]!;
  expect(await native.evaluate(state => state.inputs.length)).toBe(1);
  await decide(native, childRunId, true);
  await expect(child.getByText('completed')).toBeVisible();
  await expect(answers(page)).toHaveText(['Answer 1']);
  await decide(native, parentRunId, true);
  await expect(parent.getByText('completed')).toHaveCount(2);
  await expect(answers(page)).toHaveText(['Answer 1', 'Answer 3']);
  const inputs = await native.evaluate(state => state.inputs);
  expect(inputs).toHaveLength(3);
  expect(inputs[0]!.at(-1)?.content).toBe('Unrelated previous prompt');
  for (const input of inputs.slice(1)) {
    expect(input.map(m => m.role)).toEqual(['system', 'user']);
    expect(input[1]!.content).toContain('Restore SSE from cursor');
    expect(input[1]!.content).not.toMatch(/Unrelated previous prompt|Answer 1|private PR body/);
  }
  expect(inputs[2]![1]!.content).toContain('Answer 2');

  await button(page, '定期実行').click();
  await expect(page.getByRole('listitem').filter({ hasText: 'Answer 1' })).toContainText('手動');
  await expect(page.getByRole('listitem').filter({ hasText: 'Answer 3' })).toContainText('定期巡回');
  const lastSuccess = () => page.evaluate(async () => (await window.turnstone!.listRoutines({}))[0]!.lastSuccessAt);
  await expect.poll(lastSuccess).not.toBeNull();
  const firstScan = await lastSuccess();
  await button(page, '停止').click();
  await approve(page);
  await expect(page.getByText(/停止中/)).toBeVisible();
  await button(page, '再開').click();
  await approve(page);
  await expect.poll(lastSuccess).toBeGreaterThan(firstScan!);
  expect(await native.evaluate(state => state.github)).toEqual([
    'GET /repos/acme/demo/pulls', 'GET /repos/acme/demo/pulls/42', 'GET /repos/acme/demo/pulls',
  ]);
  await page.reload();
  await button(page, 'Parent').click();
  await expect(answers(page)).toHaveText(['Answer 1', 'Answer 3']);
  await checkOrigins();
  const saved = await snapshot();
  expect(saved.runs).toHaveLength(3);
  expect(saved.delegations).toMatchObject([{ parentRunId, childRunId, resolvedAt: expect.any(Number) }]);
  expect(saved.messages.filter(m => m.role === 'assistant').map(m => m.runId))
    .toEqual([pending.runs[0]!.id, parentRunId]);
});

interface Observation {
  pids: number[];
  subscriptions: { thread: string; cursor: string }[];
}

test('SIGKILL during delegation resumes the same SSE cursor and delivers once after lease expiry',
  async ({ app, page }) => {
    test.setTimeout(90_000);
    const { native, threadId, snapshot } = await workspace(app, page);
    const { parent, child } = await schedule(page);
    const before = await snapshot();
    const { childRunId, parentRunId } = before.delegations[0]!;
    await expect.poll(() => native.evaluate(state => state.prompt)).toContain(childRunId);
    await message(page).fill('keep this draft');
    const observe = () => app.evaluate(() => (globalThis as typeof globalThis & { observed: Observation }).observed);
    const { pids, subscriptions } = await observe();
    expect(pids).toHaveLength(1);
    expect(subscriptions).toHaveLength(1);
    expect(subscriptions[0]!.thread).toBe(threadId);
    expect(Number(subscriptions[0]!.cursor)).toBeLessThan(before.cursor);
    const main = app.process().pid;
    process.kill(pids[0]!, 'SIGKILL');
    await expect(page.getByText('再接続中', { exact: true })).toBeVisible();
    await expect(page.getByRole('navigation').getByRole('status')).toHaveText('接続済み');
    const restarted = await observe();
    expect(restarted.pids).toHaveLength(2);
    expect(restarted.pids[1]).not.toBe(pids[0]);
    expect(restarted.subscriptions.slice(1)).toEqual([{ thread: threadId, cursor: String(before.cursor) }]);
    expect(app.process().pid).toBe(main);
    expect(app.windows()).toEqual([page]);
    await expect(message(page)).toHaveValue('keep this draft');
    await expect(parent.getByText('waiting_for_child')).toBeVisible();
    await expect(answers(page)).toHaveCount(0);
    // Wait on the real 30 s lease; no clock mock, DB write or manual reload.
    await expect.poll(() => native.evaluate(state => state.prompt), { timeout: 45_000 })
      .toContain(childRunId + ' · 試行 2');
    await decide(native, childRunId, true);
    await expect(child.getByText('completed')).toBeVisible();
    await decide(native, parentRunId, true);
    await expect(parent.getByText('completed')).toHaveCount(2);
    await expect(answers(page)).toHaveText(['Answer 2']);
    await expect(page.getByRole('log').getByText('定期巡回', { exact: true })).toBeVisible();
    await expect(page.getByRole('log').getByText('あなた', { exact: true })).toHaveCount(0);
    expect(await native.evaluate(state => state.inputs.length)).toBe(2);
    const after = await snapshot();
    expect(after.cursor).toBeGreaterThan(before.cursor);
    expect(after.runs.map(run => run.id)).toEqual(before.runs.map(run => run.id));
    expect(after.messages).toEqual([...before.messages, expect.objectContaining({
      runId: parentRunId, role: 'assistant', content: 'Answer 2',
    })]);
    await expect(message(page)).toHaveValue('keep this draft');
  });
