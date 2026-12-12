import { http, type AuthStatus } from '@turnstone/shared';
import type { IpcMain, WebContents } from 'electron';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transpileModule, ModuleKind, ScriptTarget } from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';
import type { WorkspaceBridge } from '../src/bridge.js';
import { register } from '../src/ipc.js';
import { eventFilter, publicData } from '../src/privacy.js';

afterEach(() => vi.unstubAllGlobals());

it('executes the sandbox preload with only Electron and exposes no generic channel or event', async () => {
  const expose = vi.fn();
  const ipcRenderer = { invoke: vi.fn().mockResolvedValue(undefined), on: vi.fn(), removeListener: vi.fn() };
  const source = readFileSync(new URL('../src/preload.cts', import.meta.url), 'utf8');
  const { outputText } = transpileModule(source, {
    compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2023 },
  });
  const require = vi.fn(() => ({ contextBridge: { exposeInMainWorld: expose }, ipcRenderer }));
  runInNewContext(outputText, { require, exports: {}, crypto });
  expect(require.mock.calls).toEqual([['electron']]);
  expect(expose.mock.calls[0]![0]).toBe('turnstone');
  const api = expose.mock.calls[0]![1] as WorkspaceBridge;
  expect(Object.keys(api).sort()).toEqual([
    ...Object.keys(http), 'getInfo', 'signIn', 'status', 'signOut', 'subscribe', 'listPullRequests', 'retryCore',
  ].sort());
  await api.signIn('openai');
  expect(ipcRenderer.invoke).toHaveBeenCalledWith('turnstone:signIn', 'openai');
  const listener = vi.fn();
  const off = api.subscribe('t', 42, listener);
  const [, id, thread, cursor] = ipcRenderer.invoke.mock.calls[1]!;
  expect([thread, cursor]).toEqual(['t', 42]);
  const receive = ipcRenderer.on.mock.calls[0]![1];
  receive({ sender: 'private' }, 'wrong', { event: { id: 1 } });
  receive({ sender: 'private' }, id, { event: { id: 44 } });
  expect(listener.mock.calls).toEqual([[{ id: 44 }]]);
  off();
  off();
  expect(ipcRenderer.removeListener).toHaveBeenCalledExactlyOnceWith('turnstone:notice', receive);
  expect(ipcRenderer.invoke).toHaveBeenLastCalledWith('turnstone:unsubscribe', id);
});

function fixture() {
  const url = 'file:///desktop/index.html';
  const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
  const ipc = { handle: (channel: string, handler: () => Promise<unknown>) => handlers.set(channel, handler) };
  const sender = { mainFrame: { url }, isDestroyed: () => false, send: vi.fn() };
  const event = { sender, senderFrame: sender.mainFrame };
  const signIn = vi.fn(async (provider: AuthStatus['provider']) => ({ provider, status: 'ready' as const }));
  const listPullRequests = vi.fn().mockResolvedValue([]);
  const stop = register(ipc as unknown as IpcMain, () => sender as unknown as WebContents, url, {
    version: '1.0', coreState: () => 'ready', endpoint: () => ({ port: 1234, token: 'runtime-only' }),
    signIn, status: signIn, signOut: signIn, retryCore: vi.fn(), listPullRequests,
  });
  const call = (name: string, ...args: unknown[]) => handlers.get('turnstone:' + name)!(event, ...args);
  return { call, handlers, event, signIn, stop, listPullRequests };
}

it('rejects other windows, nested frames and even a query on the expected local page', async () => {
  const { handlers, signIn, event } = fixture();
  for (const handle of handlers.values()) {
    await expect(handle({ ...event, senderFrame: null }, 'openai')).rejects.toThrow('Forbidden');
    await expect(handle({ ...event, sender: {} }, 'openai')).rejects.toThrow('Forbidden');
    await expect(handle({ ...event, senderFrame: { ...event.senderFrame } }, 'openai')).rejects.toThrow('Forbidden');
  }
  event.senderFrame.url += '?wrong';
  await expect(handlers.get('turnstone:signIn')!(event, 'openai')).rejects.toThrow('Forbidden');
  expect(signIn).not.toHaveBeenCalled();
});

it('validates each operation, arguments, auth, subscription, repository and idempotency key before I/O', async () => {
  const { call, signIn, listPullRequests } = fixture();
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  for (const operation of Object.keys(http)) {
    await expect(call(operation, { url: 'https://example.org' }, 'key')).rejects.toThrow();
  }
  await expect(call('listBots', { unknown: true })).rejects.toThrow();
  await expect(call('createThread', { botId: 'b' }, 'bad\nkey')).rejects.toThrow();
  await expect(call('subscribe', 'id', 't', -1)).rejects.toThrow();
  await expect(call('subscribe', 'id', '../other', 0)).rejects.toThrow();
  await expect(call('listPullRequests', '../other')).rejects.toThrow();
  await expect(call('signIn', 'other')).rejects.toThrow();
  await expect(call('signIn', 'openai', 'value')).rejects.toThrow();
  expect(signIn).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  expect(listPullRequests).not.toHaveBeenCalled();
  await expect(call('status', 'openai')).resolves.toEqual({ provider: 'openai', status: 'ready' });
});

it('rejects extra auth fields, strips PR bodies, and never returns raw exceptions', async () => {
  const { call, signIn, listPullRequests } = fixture();
  signIn.mockResolvedValueOnce(Object.assign({ provider: 'openai' as const, status: 'ready' as const },
    { token: 'private' })).mockRejectedValueOnce(new Error('private'));
  for (let i = 0; i < 2; i++) {
    await expect(call('signIn', 'openai')).rejects.toThrow(/^Operation unavailable$/);
  }
  listPullRequests.mockResolvedValue([{ number: 3, repository: 'owner/repo', title: 'Bearer private',
    body: 'do not send', author: 'bot', createdAt: 1, updatedAt: 2 }]);
  expect(JSON.stringify(await call('listPullRequests', 'owner/repo'))).not.toMatch(/private|do not send/);
});

it('masks nested credentials, OAuth codes, repeated references, and tokens split between SSE frames', () => {
  const item = { name: 'visible', headers: { opaque: 'private' }, accessToken: 'private' };
  const safe = publicData({ items: [item, item], token: 'private', content:
    'sk-private ghp_private ?code=private&x=1 Bearer private Cookie: id=private' });
  expect(JSON.stringify(safe)).not.toContain('private');
  expect(safe.items.map(i => i.name)).toEqual(['visible', 'visible']);
  const filter = eventFilter([]);
  const chunks = ['回答です。s', 'k-', 'private', ' more'].map((text, id) => filter({
    type: 'run.delta', id: id + 1, text, attempt: 1, threadId: 't', runId: 'r', createdAt: 1,
  }));
  expect(JSON.stringify(chunks)).not.toContain('private');
});
