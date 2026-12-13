import { expect } from '@playwright/test';
import { demoPrompt } from '../../apps/desktop/src/parallelDemo.js';
import { addBot, answers, approve, button, message, test } from './desktop.js';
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

test('a local bot added between interrupted setup and retry does not replace either approved reviewer',
  async ({ app, page }) => {
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]!.webContents.ipc.handleOnce('turnstone:createThread', () => {
        throw new Error('Interrupted setup');
      });
    });
    await button(page, 'デモチームを作成').click();
    await expect(button(page, '準備を再開')).toBeVisible();
    await addBot(page, '追加 Bot');
    await button(page, '準備を再開').click();
    await button(page, '並列委任デモ').click();
    const approval = page.getByRole('dialog');
    await expect(approval).toContainText('操作性担当 と 復旧担当');
    await expect(approval).not.toContainText('追加 Bot');
    await approve(page);
    await expect(answers(page)).toHaveText([/レビュー結果/]);
    const { bots, runs } = await page.evaluate(async () => {
      const api = window.turnstone!;
      const [thread] = await api.listThreads({});
      return { bots: await api.listBots({}), runs: (await api.getThread({ threadId: thread!.id })).runs };
    });
    expect(bots.map(bot => bot.name)).toEqual(['まとめ役', '操作性担当', '復旧担当', '追加 Bot']);
    expect(runs).toMatchObject(bots.slice(0, 3).map(bot => ({ botId: bot.id, status: 'succeeded' })));
  });

test('finishing setup in the background leaves an in-progress shared Brain edit open', async ({ app, page }) => {
  const gate = await app.evaluateHandle(() => {
    const local = globalThis.fetch;
    let release!: () => void;
    const block = new Promise<void>(resolve => { release = resolve; });
    let pending = false;
    globalThis.fetch = async (input, options) => {
      const response = await local(input, options);
      if (options?.method === 'POST' && new URL(String(input)).pathname === '/v1/threads') {
        pending = true;
        await block;
      }
      return response;
    };
    return { pending: () => pending, finish() { globalThis.fetch = local; release(); } };
  });
  try {
    await button(page, 'デモチームを作成').click();
    await expect.poll(() => gate.evaluate(g => g.pending())).toBe(true);
    await button(page, 'Brain').click();
    await button(page, '項目を追加').click();
    const draft = page.getByRole('textbox', { name: '記憶 1' });
    await draft.fill('チーム共通のメモ');
    await gate.evaluate(g => g.finish());
    await expect(button(page, '復旧担当')).toBeVisible();
    await expect(button(page, 'Bot を追加')).toBeEnabled();
    await expect(draft).toHaveValue('チーム共通のメモ');
    await expect(button(page, '変更を保存')).toBeEnabled();
  } finally {
    await gate.evaluate(g => g.finish());
  }
});
