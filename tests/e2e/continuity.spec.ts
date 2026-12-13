import { expect, type ElectronApplication, type Page } from '@playwright/test';
import { addBot, answers, button, message, newThread, send, test } from './desktop.js';

const status = (page: Page) => page.getByRole('navigation').getByRole('status');
const selector = (page: Page) => page.getByLabel('スレッド', { exact: true });

// Reject exactly one invoke at the window boundary. Electron then falls back
// to the real ipcMain handler for every subsequent request.
function interrupt(app: ElectronApplication, channel: 'info' | 'subscribe') {
  return app.evaluate(({ BrowserWindow }, channel) => {
    BrowserWindow.getAllWindows()[0]!.webContents.ipc.handleOnce('turnstone:' + channel, () => {
      throw new Error('Transient IPC interruption');
    });
  }, channel);
}

test('a failed status poll reloads the catalog without switching the initial thread', async ({ app, page }) => {
  await addBot(page, 'Writer');
  const selected = await newThread(page);
  await send(page, 'history');
  await expect(answers(page)).toHaveText(['history']);
  // After initial load the active thread has not been explicitly selected.
  await page.reload();
  await expect(answers(page)).toHaveText(['history']);
  await expect(status(page)).toHaveText('接続済み');
  await message(page).fill('入力中のメモ');
  const newer = await page.evaluate(async threadId => {
    const api = window.turnstone!;
    const { thread } = await api.getThread({ threadId });
    return api.createThread({ botId: thread.botId }, crypto.randomUUID());
  }, selected);
  await expect(selector(page).locator('option')).toHaveCount(1);
  await interrupt(app, 'info');
  await expect(status(page)).toHaveText('再接続中');
  await expect(page.locator('.workspace .banner')).toContainText('Core に再接続しています。');
  await expect(button(page, '新規スレッド')).toBeDisabled();
  await message(page).fill('再接続中に編集したメモ');
  await expect(status(page)).toHaveText('接続済み');
  await expect(button(page, '新規スレッド')).toBeEnabled();
  await expect(selector(page).locator('option')).toHaveCount(2);
  await expect(selector(page)).toHaveValue(selected);
  await expect(message(page)).toHaveValue('再接続中に編集したメモ');
  await expect(answers(page)).toHaveText(['history']);
  await selector(page).selectOption(newer.id);
  await expect(message(page)).toHaveValue('');
  await expect(page.getByRole('article')).toHaveCount(0);
  await selector(page).selectOption(selected);
  await expect(message(page)).toHaveValue('再接続中に編集したメモ');
});

test('manual reconnect restores a rejected subscription and keeps bot drafts separate', async ({ app, page }) => {
  await addBot(page, 'Writer');
  const writer = await newThread(page);
  await message(page).fill('Writer draft');
  await addBot(page, 'Reader');
  const reader = await newThread(page);
  await message(page).fill('Reader draft');
  await interrupt(app, 'subscribe');
  await button(page, 'Writer').click();
  await expect(status(page)).toHaveText('再接続中');
  await expect(message(page)).toHaveValue('Writer draft');
  // A committed answer in the gap must be recovered once, even if no new
  // event arrives after the subscription is accepted.
  const run = await page.evaluate(threadId => window.turnstone!.startRun({
    threadId, prompt: 'During the gap',
  }, crypto.randomUUID()), writer);
  await expect.poll(() => page.evaluate(async runId =>
    (await window.turnstone!.getRun({ runId })).status, run.id)).toBe('succeeded');
  await expect(answers(page)).toHaveCount(0);
  await button(page, '再接続').click();
  await expect(status(page)).toHaveText('接続済み');
  await expect(selector(page)).toHaveValue(writer);
  await expect(message(page)).toHaveValue('Writer draft');
  await expect(answers(page)).toHaveText(['During the gap']);
  await send(page, 'After reconnect');
  await expect(answers(page)).toHaveText(['During the gap', 'After reconnect']);
  await button(page, 'Reader').click();
  await expect(selector(page)).toHaveValue(reader);
  await expect(message(page)).toHaveValue('Reader draft');
  await expect(page.getByRole('article')).toHaveCount(0);
});

test('a Core restart followed by resume keeps the older thread, its history and draft', async ({ app, page }) => {
  await addBot(page, 'Writer');
  const first = await newThread(page);
  await send(page, 'Saved answer');
  await expect(answers(page)).toHaveText(['Saved answer']);
  await message(page).fill('First draft');
  const second = await newThread(page);
  await message(page).fill('Second draft');
  await selector(page).selectOption(first);
  await expect(message(page)).toHaveValue('First draft');
  await expect(status(page)).toHaveText('接続済み');
  const observe = () => app.evaluate(() => (globalThis as typeof globalThis & {
    observed: { pids: number[]; subscriptions: { thread: string; cursor: string }[] };
  }).observed);
  const initial = await observe();
  expect(initial.pids).toHaveLength(1);
  process.kill(initial.pids[0]!, 'SIGKILL');
  await expect.poll(async () => (await observe()).pids).toHaveLength(2);
  await expect.poll(async () => (await observe()).subscriptions.length).toBeGreaterThan(initial.subscriptions.length);
  await expect(status(page)).toHaveText('接続済み');
  const restarted = await observe();
  await app.evaluate(({ powerMonitor }) => { powerMonitor.emit('resume'); });
  await expect.poll(async () => (await observe()).subscriptions.length).toBe(restarted.subscriptions.length + 1);
  await expect(status(page)).toHaveText('接続済み');
  await expect(selector(page)).toHaveValue(first);
  await expect(message(page)).toHaveValue('First draft');
  await expect(answers(page)).toHaveText(['Saved answer']);
  await selector(page).selectOption(second);
  await expect(message(page)).toHaveValue('Second draft');
  await expect(page.getByRole('article')).toHaveCount(0);
  expect((await observe()).pids).toEqual(restarted.pids);
});
