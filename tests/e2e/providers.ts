import { expect, type ElectronApplication, type Page } from '@playwright/test';
import type { ProviderRequest } from '@turnstone/shared';
import { button } from './desktop.js';

// Only replace OS interactions and off-machine HTTP in Main. The renderer, IPC,
// vault files, provider adapters, scheduler and Core loopback run unchanged.
export async function services(app: ElectronApplication, saved?: { openai: string; github: string }) {
  return app.evaluateHandle(({ clipboard, dialog, safeStorage, shell }, saved) => {
    const keys = { openai: 'sk-' + crypto.randomUUID(), github: 'ghp_' + crypto.randomUUID() };
    const keyring = new Map<string, string>();
    if (saved) {
      keyring.set(saved.openai, keys.openai);
      keyring.set(saved.github, keys.github);
    }
    let respond: ((allow: boolean) => void) | undefined;
    let finishLogin: () => void;
    const browser = new Promise<void>(resolve => { finishLogin = resolve; });
    const state = {
      locked: false,
      copy(provider: keyof typeof keys) { copied = keys[provider]; },
      clipboardEmpty: () => !copied,
      login: '',
      finishLogin: () => finishLogin(),
      prompt: '',
      decide(allow: boolean) {
        if (!respond) throw new Error('No pending decision');
        respond(allow);
      },
      github: [] as string[],
      previewFailure: undefined as 403 | 429 | undefined,
      inputs: [] as ProviderRequest['messages'][],
      unexpected: 0,
    };
    let copied = '';
    Object.assign(clipboard, { readText: async () => copied, clear: () => { copied = ''; } });
    Object.assign(safeStorage, {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => 'gnome_libsecret',
      encryptString(value: string) {
        const id = crypto.randomUUID();
        keyring.set(id, value);
        return Buffer.from(id);
      },
      decryptString(data: Buffer) {
        if (state.locked) throw new Error('Locked');
        return keyring.get(data.toString());
      },
    });
    shell.openExternal = async (url: string) => {
      state.login = url;
      await browser;
    };
    dialog.showMessageBox = async (first, second?: Electron.MessageBoxOptions) => {
      const options = second ?? first as Electron.MessageBoxOptions;
      if (state.prompt) throw new Error('Overlapping prompts');
      state.prompt = [options.message, options.detail, ...options.buttons!].join('\n');
      return new Promise<{ response: number; checkboxChecked: boolean }>(resolve => {
        const cancel = () => respond?.(false);
        respond = allow => {
          options.signal?.removeEventListener('abort', cancel);
          respond = undefined;
          state.prompt = '';
          resolve({ response: allow ? 1 : 0, checkboxChecked: false });
        };
        options.signal?.addEventListener('abort', cancel, { once: true });
      });
    };

    const local = globalThis.fetch;
    globalThis.fetch = async (input, options) => {
      const url = new URL(String(input));
      if (url.origin.startsWith('http://127.0.0.1:')) return local(input, options);
      const authorization = new Headers(options?.headers).get('authorization');
      if (url.origin === 'https://api.github.com') {
        state.github.push(options?.method + ' ' + url.pathname);
        if (options?.method === 'GET' && authorization === 'Bearer ' + keys.github) {
          const date = '2026-12-12T00:00:00Z';
          const pull = {
            number: 42, state: 'open', title: 'Restore SSE ' + keys.openai, user: { login: 'alex' },
            body: 'private PR body', created_at: date, updated_at: date,
          };
          if (url.pathname === '/repos/acme/demo/pulls' && url.searchParams.get('state') === 'open') {
            if (state.previewFailure) {
              const status = state.previewFailure;
              state.previewFailure = undefined;
              return new Response('private error ' + keys.github, {
                status, headers: status === 429 ? { 'Retry-After': '4' } : {},
              });
            }
            return Response.json([pull]);
          }
          if (url.pathname === '/repos/acme/demo/pulls/42') {
            return Response.json({ ...pull, title: 'Restore SSE from cursor' });
          }
        }
      }
      if (url.href === 'https://api.openai.com/v1/responses' && options?.method === 'POST' &&
          authorization === 'Bearer ' + keys.openai) {
        state.inputs.push(JSON.parse(String(options.body)).input);
        const events = [
          { type: 'response.output_text.delta', delta: 'Answer ' + state.inputs.length },
          { type: 'response.completed', response: { status: 'completed' } },
        ];
        return new Response(events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
          { headers: { 'Content-Type': 'text/event-stream' } });
      }
      state.unexpected++;
      throw new Error('Unexpected external request');
    };
    return state;
  }, saved);
}

export type Services = Awaited<ReturnType<typeof services>>;

export async function decide(native: Services, prompt: string, allow: boolean) {
  await expect.poll(() => native.evaluate(state => state.prompt)).toContain(prompt);
  await native.evaluate((state, allow) => state.decide(allow), allow);
}

export function card(page: Page, name: string) {
  return page.getByRole('article').filter({ has: page.getByRole('heading', { name, exact: true }) });
}

export async function importKey(page: Page, native: Services, provider: 'openai' | 'github') {
  const name = provider === 'openai' ? 'OpenAI API' : 'GitHub';
  await button(page, '接続設定').click();
  const providerCard = card(page, name);
  await expect(providerCard).toContainText('未接続');
  await native.evaluate((state, provider) => state.copy(provider), provider);
  await providerCard.getByRole('button', { name: '安全に取り込む' }).click();
  await decide(native, name, true);
  await expect(providerCard).toContainText('キー保存済み');
  expect(await native.evaluate(state => state.clipboardEmpty())).toBe(true);
}
