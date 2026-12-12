import { http, MAX_RETRY_AFTER_MS, type AuthStatus } from '@turnstone/shared';
import type { IpcMain, WebContents } from 'electron';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { transpileModule, ModuleKind, ScriptTarget } from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';
import type { WorkspaceBridge } from '../src/bridge.js';
import { register } from '../src/ipc.js';
import { eventFilter, publicData } from '../src/privacy.js';
import { createLogger } from '../../../packages/providers/src/logger.js';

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

it('returns only the preview failure category and a bounded delay, never provider error details', async () => {
  const { call, listPullRequests } = fixture();
  const preview = (code: string, retryAfterMs: unknown) => {
    listPullRequests.mockRejectedValueOnce(Object.assign(new Error('private'), {
      code, retryAfterMs, blockedUntil: 1234, connection: 'private', headers: { token: 'private' },
    }));
    return call('listPullRequests', 'owner/repo');
  };
  await expect(preview('auth_required', 123)).resolves.toStrictEqual({ code: 'auth_required' });
  for (const retryAfterMs of [1, 12_000, MAX_RETRY_AFTER_MS]) {
    await expect(preview('rate_limit', retryAfterMs)).resolves.toStrictEqual({ code: 'rate_limit', retryAfterMs });
  }
  for (const delay of [undefined, 'private', -1, 0, 1.5, NaN, Infinity, MAX_RETRY_AFTER_MS + 1]) {
    await expect(preview('rate_limit', delay)).resolves.toStrictEqual({ code: 'rate_limit', retryAfterMs: null });
  }
  await expect(preview('private', 123)).rejects.toThrow(/^Operation unavailable$/);
  listPullRequests.mockRejectedValueOnce(new Error('auth_required rate_limit private'));
  await expect(call('listPullRequests', 'owner/repo')).rejects.toThrow(/^Operation unavailable$/);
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

const marker = 'SyntheticOnly_8F93B55C';
const examples = [
  'Bearer ' + marker, 'sk-' + marker, 'github_pat_' + marker, 'xoxb-' + marker,
  '?code=' + marker, 'Cookie: id=' + marker, 'Authorization: Basic ' + marker,
  JSON.stringify({ client_secret: marker }), JSON.stringify({ 'api-key': 'with spaces ' + marker }),
];

it('isolates the same markers across nested diagnostics, serialized DTOs and IPC', async () => {
  const repository = 'acme/sk-tools';
  const exception = Object.assign(new Error(marker, { cause: new Error(marker) }), { context: marker });
  const record = { operation: 'github.list', details: [
    { 'client-secret': marker, refreshToken: marker, api_key: marker, 'set-cookie': marker },
    { headers: { arbitrary: marker }, env: { ANY: marker }, details: [exception] },
    ...examples.map(title => ({ title, repository })),
  ] };
  const lines: string[] = [];
  const log = createLogger(line => lines.push(line), () => [marker]);
  log('error', { ...record, details: [...record.details, { code: marker, status: 'sk-' + marker }] });
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain('github.list');
  expect(lines[0]).not.toContain(marker);
  expect(JSON.stringify(publicData(record))).not.toContain(marker);
  const { call, listPullRequests, signIn } = fixture();
  signIn.mockRejectedValueOnce(exception);
  await expect(call('signIn', 'openai')).rejects.toThrow(/^Operation unavailable$/);
  listPullRequests.mockResolvedValue(examples.map((title, index) => ({
    repository, number: index + 1, title, body: marker, author: 'bot', createdAt: 1, updatedAt: 2,
  })));
  const result = await call('listPullRequests', repository);
  expect(result).toMatchObject(examples.map(() => ({ repository, body: '', author: 'bot' })));
  expect(JSON.stringify(result)).not.toContain(marker);
});

it('filters every split point before deltas can reconstruct a marker, independently per attempt', () => {
  const delta = (text: string, id: number, attempt = 1) => ({
    type: 'run.delta' as const, id, text, attempt, threadId: 't', runId: 'r', createdAt: 1,
  });
  for (const text of [...examples, marker]) {
    for (let offset = 0; offset <= text.length; offset++) {
      const filter = eventFilter(text === marker ? [marker] : []);
      const output = [text.slice(0, offset), text.slice(offset)].map((chunk, i) => filter(delta(chunk, i + 1)));
      expect(output.map(event => event.type === 'run.delta' && event.text).join('')).not.toContain(marker);
      if (text === marker) expect(JSON.stringify(output)).not.toContain(marker.slice(0, 5));
      expect(filter(delta('ordinary text', 3, 2))).toMatchObject({ text: 'ordinary text' });
    }
  }
});
