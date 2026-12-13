import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, type Page } from '@playwright/test';
import { addBot, button, newThread, test } from './desktop.js';
import { card, importKey, services } from './providers.js';

async function checkBoundary(page: Page) {
  const surface = await page.evaluate(async () => {
    const bridge = window.turnstone!;
    const info = await bridge.getInfo();
    const status = await bridge.status('openai');
    const sensitive = /\b(?:sk-|ghp_)[\w-]{12,}|\bBearer\s+\S+|[0-9a-f]{64}/i;
    const seen = new Set<unknown>();
    function exposed(value: unknown): boolean {
      if (typeof value === 'string') return sensitive.test(value);
      if (!value || typeof value !== 'object' || seen.has(value)) return false;
      seen.add(value);
      if (value !== window && !Array.isArray(value) &&
          ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
      return Object.values(Object.getOwnPropertyDescriptors(value)).some(d => exposed(d.value));
    }
    return {
      node: ['require', 'process', 'Buffer', 'ipcRenderer', 'module', 'exports', '__dirname', '__filename',
        'global'].filter(key => key in window),
      methods: Object.getOwnPropertyNames(bridge).sort(),
      leaks: exposed(window) || exposed([info, status, await bridge.health({}),
        document.documentElement.outerHTML, JSON.stringify(localStorage), JSON.stringify(sessionStorage)]),
      infoKeys: Object.keys(info).sort(), statusKeys: Object.keys(status).sort(),
    };
  });
  expect(surface).toEqual({
    node: [], leaks: false, infoKeys: ['core', 'version'], statusKeys: ['provider', 'status'],
    methods: [
      'getInfo', 'retryCore', 'status', 'signIn', 'signOut', 'listPullRequests', 'subscribe',
      'health', 'listBots', 'createBot', 'listThreads', 'createThread', 'getThread', 'startRun',
      'getRun', 'cancelRun', 'readBrain', 'commitBrain', 'listRoutines', 'createRoutine', 'setRoutineEnabled',
    ].sort(),
  });
}

test('one recheck reads Codex once after unlock and keeps status polling fresh', async ({ app, page, profile }) => {
  await services(app);
  const home = join(profile, 'codex');
  await mkdir(home, { recursive: true });
  const reads = () => readFile(join(home, 'account-reads'), 'utf8');
  const oauth = card(page, 'ChatGPT Subscription');
  await page.clock.install();
  const owner = new DatabaseSync(join(home, '.turnstone-codex.sqlite'));
  try {
    owner.exec('BEGIN IMMEDIATE');
    await button(page, '接続設定').click();
    await expect(oauth).toContainText('利用不可');
    await oauth.getByRole('button', { name: '再確認' }).click();
    await expect(oauth).toContainText('利用不可');
    await expect(reads()).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    owner.close();
  }
  await oauth.getByRole('button', { name: '再確認' }).click();
  await expect(oauth).toContainText('未接続');
  expect(await reads()).toBe('read\n');

  await writeFile(join(home, 'signed-in'), '');
  await page.clock.fastForward(60_000);
  await expect(oauth).toContainText('接続済み');
  expect(await reads()).toBe('read\nread\n');
});

test('locked keys are not unregistered, and rechecking after unlock needs no new import', async ({
  app, page, profile,
}) => {
  const native = await services(app);
  await importKey(page, native, 'openai');
  const path = join(profile, 'vault/openai.bin');
  const stored = await readFile(path);
  const openai = card(page, 'OpenAI API');
  await native.evaluate(state => { state.locked = true; });
  await button(page, 'チャット').click();
  await button(page, '接続設定').click();
  await expect(openai).toContainText('利用不可');
  await expect(openai).toContainText('ロック中');
  await expect(openai).not.toContainText('未登録');
  await expect(openai.getByRole('button')).toHaveText(['再確認']);
  await native.evaluate(state => { state.locked = false; });
  await openai.getByRole('button', { name: '再確認' }).click();
  await expect(openai).toContainText('キー保存済み');
  expect(await readFile(path)).toEqual(stored);
  await openai.getByRole('button', { name: '接続を解除' }).click();
  await expect(openai).toContainText('キー未登録');
  await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
});

test('IPC key import and Codex status expose only public metadata across reload', async ({ app, page, profile }) => {
  const native = await services(app);
  await checkBoundary(page);
  await importKey(page, native, 'openai');
  const stored = await readFile(join(profile, 'vault/openai.bin'));
  expect(stored.length).toBeGreaterThan(0);
  expect(stored.includes('sk-')).toBe(false);
  const oauth = card(page, 'ChatGPT Subscription');
  await expect(oauth).toContainText('未接続');
  await button(page, 'ChatGPT でログイン').click();
  await expect(oauth).toContainText('ブラウザでの認証を待っています');
  await expect.poll(() => native.evaluate(state => state.login)).toBe('https://auth.openai.com/oauth/authorize?state=e2e');
  await native.evaluate(state => state.finishLogin());
  await expect(oauth).toContainText('接続済み');
  await expect(oauth.getByRole('alert')).toHaveCount(0);
  await checkBoundary(page);
  await page.reload();
  await button(page, '接続設定').click();
  const openai = card(page, 'OpenAI API');
  await expect(openai).toContainText('キー保存済み');
  await expect(oauth).toContainText('接続済み');
  await checkBoundary(page);
  for (const provider of [oauth, openai]) {
    await provider.getByRole('button', { name: '接続を解除' }).click();
    await expect(provider).toContainText('未接続');
  }
  await expect(readFile(join(profile, 'vault/openai.bin'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('GitHub preview separates permissions from an active cooldown and recovers without early GETs', async ({ app, page }) => {
  const native = await services(app);
  await importKey(page, native, 'github');
  await addBot(page, 'Watcher');
  await newThread(page);
  await button(page, '定期実行').click();
  const preview = button(page, 'PR 一覧を取得');
  const repository = page.getByLabel('リポジトリ');
  const alert = page.getByRole('alert');
  await repository.fill('invalid');
  await preview.click();
  await expect(alert).toContainText('リポジトリ名');
  await expect(alert).not.toContainText('読み取り権限');
  await repository.fill('acme/demo');
  await expect(alert).toHaveCount(0);
  await native.evaluate(state => { state.previewFailure = 403; });
  await preview.click();
  await expect(alert).toContainText('読み取り権限');
  await expect(alert).not.toContainText('待機');
  await native.evaluate(state => { state.previewFailure = 429; });
  await preview.click();
  await expect(alert).toContainText('GitHub の利用制限');
  await expect(alert).not.toContainText('読み取り権限');
  await expect(preview).toBeDisabled();
  await button(page, 'チャット').click();
  await button(page, '定期実行').click();
  await repository.fill('acme/demo');
  await preview.click();
  await expect(alert).toContainText('待機中');
  await expect(alert).toContainText(/再取得の目安：.*\d+:\d+:\d+/);
  await expect(alert).not.toContainText('読み取り権限');
  await expect(preview).toBeDisabled();
  await repository.fill('acme/other');
  await expect(preview).toBeDisabled();
  await repository.fill('acme/demo');
  await checkBoundary(page);
  await expect(preview).toBeEnabled();
  await expect(alert).toHaveCount(0);
  expect(await native.evaluate(state => state.github)).toEqual(Array(2).fill('GET /repos/acme/demo/pulls'));
  await preview.click();
  await expect(page.getByRole('listitem').filter({ hasText: '#42' })).toContainText('Restore SSE [非表示]');
  await expect(page.getByText(/待機中|読み取り権限|利用制限/)).toHaveCount(0);
  expect(await native.evaluate(state => state.github)).toEqual(Array(3).fill('GET /repos/acme/demo/pulls'));
  expect(await native.evaluate(state => state.unexpected)).toBe(0);
});

test('GitHub preview is read only, strips the PR body and masks key-shaped titles at IPC', async ({ app, page }) => {
  const native = await services(app);
  await importKey(page, native, 'github');
  await addBot(page, 'Watcher');
  await newThread(page);
  await button(page, '定期実行').click();
  await expect(page.getByText(/読み取り専用/)).toBeVisible();
  await page.getByLabel('リポジトリ').fill('acme/demo');
  await button(page, 'PR 一覧を取得').click();
  const item = page.getByRole('listitem').filter({ hasText: '#42' });
  await expect(item).toContainText('alex');
  await expect(item).toContainText('Restore SSE [非表示]');
  await expect(item.getByRole('button')).toHaveCount(0);
  await expect(item.getByRole('link')).toHaveCount(0);
  const pulls = await page.evaluate(() => window.turnstone!.listPullRequests('acme/demo'));
  expect(pulls).toMatchObject([{ number: 42, title: 'Restore SSE [非表示]', body: '' }]);
  expect(await native.evaluate(state => state.github)).toEqual(Array(2).fill('GET /repos/acme/demo/pulls'));
  expect(await native.evaluate(state => state.unexpected)).toBe(0);
  await checkBoundary(page);
});
