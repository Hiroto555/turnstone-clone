import { expect, type Page } from '@playwright/test';
import { addBot, answers, approve, button, message, newThread, send, test } from './desktop.js';
import { decide, importKey, services } from './providers.js';

async function choose(page: Page, ...names: string[]) {
  await button(page, '委任先を選択').click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByRole('checkbox', { name: 'まとめ役', exact: true })).toHaveCount(0);
  for (const name of names) await dialog.getByRole('checkbox', { name, exact: true }).check();
  await button(page, '選択を反映').click();
  await expect(dialog).toHaveCount(0);
}

test('an approved message delegates once in bot order and the next message stays with the parent', async ({ page }) => {
  const names = ['設計担当', '別担当', '検証担当', 'まとめ役'];
  for (const name of names) await addBot(page, name);
  const threadId = await newThread(page);
  const snapshot = () => page.evaluate(threadId => window.turnstone!.getThread({ threadId }), threadId);
  const bots = await page.evaluate(() => window.turnstone!.listBots({}));
  const before = await snapshot();
  const prompt = '再起動の手順を確認してください';
  await message(page).fill(prompt);
  await choose(page, '検証担当', '設計担当'); // Reverse click order on purpose.
  const review = async () => {
    await button(page, '依頼を確認').click();
    const dialog = page.getByRole('dialog');
    await expect(dialog).toContainText(prompt);
    await expect(dialog).toContainText('設計担当');
    await expect(dialog).toContainText('検証担当');
    await expect(dialog).not.toContainText('別担当');
    expect(await snapshot()).toEqual(before);
  };
  await review();
  await button(page, 'キャンセル').click();
  await expect(message(page)).toHaveValue(prompt);
  await review();
  await approve(page);
  await expect(message(page)).toHaveValue('');
  await expect(answers(page)).toHaveText([/設計担当[\s\S]*再起動の手順[\s\S]*検証担当[\s\S]*再起動の手順/]);
  const done = await snapshot();
  const parentRunId = done.runs[0]!.id;
  expect(done.runs).toMatchObject([
    { botId: bots[3]!.id, parentRunId: null, prompt, status: 'succeeded' },
    { botId: bots[0]!.id, parentRunId, prompt, status: 'succeeded' },
    { botId: bots[2]!.id, parentRunId, prompt, status: 'succeeded' },
  ]);
  expect(done.delegations).toMatchObject([0, 1].map(ordinal => ({
    parentRunId, childRunId: done.runs[ordinal + 1]!.id, ordinal, resolvedAt: expect.any(Number),
  })));
  expect(done.messages).toMatchObject([
    { role: 'user', runId: parentRunId, content: prompt }, { role: 'assistant', runId: parentRunId },
  ]);
  const result = done.messages[1]!.content;
  await send(page, '親だけに依頼');
  await expect(answers(page)).toHaveText([result, '親だけに依頼']);
  const after = await snapshot();
  expect(after.delegations).toEqual(done.delegations);
  expect(after.runs).toHaveLength(4);
  await page.reload();
  await button(page, 'まとめ役').click();
  await expect(answers(page)).toHaveText([result, '親だけに依頼']);
  expect(await snapshot()).toEqual(after);
});

test('an external child waits for its own native approval before sending the selected prompt', async ({ app, page }) => {
  const native = await services(app);
  await importKey(page, native, 'openai');
  await addBot(page, '外部担当', 'openai');
  await addBot(page, 'まとめ役');
  const threadId = await newThread(page);
  const prompt = '変更点を整理してください';
  await message(page).fill(prompt);
  await choose(page, '外部担当');
  await button(page, '依頼を確認').click();
  await expect(page.getByRole('dialog')).toContainText('外部担当');
  await approve(page);
  await expect.poll(() => native.evaluate(state => state.prompt)).toContain('OpenAI API');
  const pending = await page.evaluate(threadId => window.turnstone!.getThread({ threadId }), threadId);
  expect(pending.runs).toMatchObject([
    { status: 'waiting_for_child' }, { parentRunId: pending.runs[0]!.id, prompt, status: 'running' },
  ]);
  expect(await native.evaluate(state => state.inputs)).toEqual([]);
  await expect(answers(page)).toHaveCount(0);
  await decide(native, pending.runs[1]!.id, true);
  await expect(answers(page)).toHaveText([/外部担当[\s\S]*Answer 1/]);
  expect(await native.evaluate(state => state.inputs.map(input => input.at(-1)?.content))).toEqual([prompt]);
  expect(await native.evaluate(state => state.unexpected)).toBe(0);
});
