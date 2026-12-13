import { mkdir, mkdtemp, realpath, rm, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { _electron, expect, test as base, type ElectronApplication, type Page } from '@playwright/test';

const desktop = resolve(import.meta.dirname, '../../apps/desktop');
const executablePath: string = createRequire(join(desktop, 'package.json'))('electron');

export function launch(profile: string) {
  return _electron.launch({
    executablePath, chromiumSandbox: true,
    args: ['--user-data-dir=' + profile, '-r', join(import.meta.dirname, 'observe.mjs'), desktop],
    env: {
      ...process.env, HOME: profile, PATH: join(profile, 'bin') + delimiter + process.env.PATH,
      XAUTHORITY: process.env.XAUTHORITY ?? join(homedir(), '.Xauthority'),
    },
  });
}

export const test = base.extend<{ profile: string; app: ElectronApplication }>({
  profile: async ({}, use) => { // eslint-disable-line no-empty-pattern -- Playwright requires destructuring
    const profile = await realpath(await mkdtemp(join(tmpdir(), 'turnstone-e2e-')));
    try {
      await mkdir(join(profile, 'bin'));
      await symlink(join(import.meta.dirname, 'codex.mjs'), join(profile, 'bin/codex'));
      await use(profile);
    } finally {
      await rm(profile, { recursive: true, force: true, maxRetries: 3 });
    }
  },
  app: async ({ profile }, use) => {
    const app = await launch(profile);
    try {
      expect(await app.evaluate(({ app }) => app.getPath('userData'))).toBe(profile);
      await use(app);
    } finally {
      await app.close();
    }
  },
  page: async ({ app }, use, info) => {
    const page = await app.firstWindow();
    const errors: Error[] = [];
    page.on('pageerror', error => errors.push(error));
    try {
      await expect(page).toHaveURL(pathToFileURL(join(desktop, 'dist/renderer/index.html')).href);
      await expect(page.getByRole('navigation').getByRole('status')).toHaveText('接続済み');
      await expect(page.locator('.workspace .banner')).toHaveCount(0);
      // firstWindow can resolve before macOS has delivered the initial show.
      // Verify the settled window after the renderer is ready, before any input.
      if (process.platform === 'darwin') {
        const native = await app.browserWindow(page);
        await expect.poll(() => native.evaluate(win => [win.isVisible(), win.isFocusable()])).toEqual([false, false]);
      }
      await use(page);
      expect(errors).toEqual([]);
    } finally {
      if (!page.isClosed() && info.status !== info.expectedStatus) {
        await info.attach('Electron', { body: await page.screenshot(), contentType: 'image/png' });
      }
    }
  },
});

export const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true });
export const message = (page: Page) => page.getByRole('textbox', { name: 'メッセージ' });
export const answers = (page: Page) => page.getByRole('log').locator('article.assistant > div');

export async function addBot(page: Page, name: string, provider = 'mock') {
  await button(page, 'Bot を追加').click();
  const dialog = page.getByRole('dialog', { name: 'Bot を作成' });
  await dialog.getByLabel('プロバイダー').selectOption(provider);
  const field = dialog.getByLabel('名前', { exact: true });
  await field.click();
  await field.fill(name);
  await expect(field).toHaveValue(name);
  await button(page, '作成する').click();
  await expect(dialog).toHaveCount(0);
  await expect(button(page, name)).toHaveAttribute('aria-pressed', 'true');
}

export async function newThread(page: Page) {
  await button(page, '新規スレッド').click();
  await expect(message(page)).toHaveValue('');
  await expect(page.getByRole('navigation').getByRole('status')).toHaveText('接続済み');
  return page.getByLabel('スレッド', { exact: true }).inputValue();
}

export async function approve(page: Page) {
  await button(page, '承認して実行').click();
  await expect(page.getByRole('dialog')).toHaveCount(0);
}

export async function send(page: Page, text: string) {
  await message(page).fill(text);
  await button(page, '依頼を確認').click();
  await expect(page.getByRole('dialog')).toContainText(text);
  await approve(page);
  await expect(message(page)).toHaveValue('');
}
