import { expect } from '@playwright/test';
import { demoPrompt } from '../../apps/desktop/src/parallelDemo.js';
import { answers, approve, button, message, test } from './desktop.js';
import { services } from './providers.js';

test('first launch creates an idle local demo team and only an approved demo starts the two reviews',
  async ({ app, page }) => {
    const native = await services(app);
    const catalog = () => page.evaluate(async () => ({
      bots: await window.turnstone!.listBots({}), threads: await window.turnstone!.listThreads({}),
    }));
    expect(await catalog()).toEqual({ bots: [], threads: [] });
    await button(page, 'デモチームを作成').click();
    await expect(button(page, 'まとめ役')).toHaveAttribute('aria-pressed', 'true');
    await expect(message(page)).toHaveValue('');
    const { bots, threads } = await catalog();
    expect(bots).toMatchObject(['まとめ役', '操作性担当', '復旧担当'].map(name => ({ name, provider: 'mock' })));
    expect(threads).toMatchObject([{ botId: bots[0]!.id }]);
    const threadId = threads[0]!.id;
    await expect(page.getByLabel('スレッド', { exact: true })).toHaveValue(threadId);
    const snapshot = () => page.evaluate(threadId => window.turnstone!.getThread({ threadId }), threadId);
    const empty = await snapshot();
    expect(empty).toMatchObject({ runs: [], messages: [], delegations: [] });
    await button(page, '並列委任デモ').click();
    await expect(page.getByRole('dialog')).toContainText(demoPrompt);
    expect(await snapshot()).toEqual(empty);
    await approve(page);
    const tree = page.getByRole('complementary');
    await expect(tree.getByText('waiting_for_child')).toBeVisible();
    await expect(tree.getByText('1 / 2 完了')).toBeVisible();
    await expect(answers(page)).toHaveCount(0);
    await expect(tree.getByText('2 / 2 完了')).toBeVisible();
    await expect(answers(page)).toHaveText([/レビュー結果[\s\S]*操作性：[\s\S]*復旧性：/]);
    const done = await snapshot();
    expect(done.runs).toMatchObject(bots.map(bot => ({ botId: bot.id, status: 'succeeded' })));
    expect(done.messages).toMatchObject([{ role: 'user', content: demoPrompt }, { role: 'assistant' }]);
    expect(await native.evaluate(({ inputs, github, prompt, unexpected }) => ({ inputs, github, prompt, unexpected })))
      .toEqual({ inputs: [], github: [], prompt: '', unexpected: 0 });
  });

test('resuming interrupted setup reuses the three bots and creates just the missing thread', async ({ app, page }) => {
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]!.webContents.ipc.handleOnce('turnstone:createThread', () => {
      throw new Error('Interrupted setup');
    });
  });
  await button(page, 'デモチームを作成').click();
  await expect(button(page, '準備を再開')).toBeVisible();
  const bots = await page.evaluate(() => window.turnstone!.listBots({}));
  expect(bots).toHaveLength(3);
  expect(await page.evaluate(() => window.turnstone!.listThreads({}))).toEqual([]);
  await page.reload();
  await expect(button(page, '準備を再開')).toBeVisible();
  await button(page, '準備を再開').click();
  await expect(message(page)).toHaveValue('');
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(await page.evaluate(() => window.turnstone!.listBots({}))).toEqual(bots);
  expect(await page.evaluate(() => window.turnstone!.listThreads({}))).toMatchObject([{ botId: bots[0]!.id }]);
  await expect(page.getByRole('article')).toHaveCount(0);
  await page.reload();
  await expect(message(page)).toHaveValue('');
  await expect(button(page, '準備を再開')).toHaveCount(0);
});
