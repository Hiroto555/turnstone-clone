import { fork, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { build } from 'vite';
import { expect, it, onTestFinished, vi } from 'vitest';
import { serve, type Broker } from '../src/broker.js';
import { Auth, Vault } from '../src/auth.js';
import { OpenAIProvider, GitHubPullRequestReader, CodexProvider } from '../../../packages/providers/src/index.js';
import { callCore } from '../src/runtime.js';

function privateChannel(decide: Broker['approve'], model?: Broker['stream']) {
  const events = new EventEmitter();
  const values = new Map<string, unknown>();
  const replies: unknown[] = [];
  const child = Object.assign(events, {
    connected: true,
    send(message: { type: string; id: string; value?: unknown }, sent: () => void) {
      replies.push(message);
      if (message.type === 'value') values.set(message.id, message.value);
      else events.emit(message.id, message.type);
      sent();
    },
  });
  const stream = vi.fn<Broker['stream']>(model ?? async function* () {
    yield { type: 'done', text: 'OK' } as const;
  });
  const dispose = serve(child as unknown as ChildProcess, {
    approve: decide, stream, listOpen: vi.fn(), get: vi.fn(),
  });
  onTestFinished(dispose);
  async function request(data: object, receive?: (value: unknown) => void) {
    const id = randomUUID();
    const reply = once(events, id);
    events.emit('message', { id, provider: 'openai', ...data });
    const [result] = await reply;
    receive?.(values.get(id));
    return result;
  }
  const input = { runId: 'r', model: 'model', messages: [{ role: 'user', content: 'hi' }] };
  const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  function attempt(attempt: number) {
    const binding = { approvalId: randomUUID(), operation: 'provider:openai', hash, runId: input.runId, attempt };
    const turn = { ...binding, type: 'model', input, expires: undefined as unknown };
    const approve = () => request({ ...binding, type: 'approve' }, permit => {
      if (permit) {
        expect(permit).toMatchObject({ ...binding, provider: 'openai', expires: expect.any(Number) });
        turn.expires = (permit as { expires: number }).expires;
      }
    });
    return { approve, turn };
  }
  return { request, input, stream, attempt, replies };
}

it('rejects missing, changed and reused model approvals on the private channel', async () => {
  const { request, input, stream, attempt } = privateChannel(async () => true);
  const { approve, turn } = attempt(1);
  expect(await request(turn)).toBe('failed');
  expect(await approve()).toBe('end');
  expect(await request({ ...turn, input: { ...input, model: 'different' } })).toBe('failed');
  expect(await request(turn)).toBe('failed');
  const next = attempt(2);
  expect(await next.approve()).toBe('end');
  expect(await request(next.turn)).toBe('end');
  expect(await request(next.turn)).toBe('failed');
  expect(stream).toHaveBeenCalledOnce();
});

it.each([true, false])('fences late approval 1 after attempt 2 decision: %s', async allowed => {
  const decisions = new Map<number, (ok: boolean) => void>();
  const { request, stream, attempt } = privateChannel(({ attempt }) =>
    new Promise(resolve => decisions.set(attempt, resolve)));
  const first = attempt(1);
  const second = attempt(2);
  const old = first.approve();
  const current = second.approve();
  decisions.get(2)!(allowed);
  expect(await current).toBe('end');
  decisions.get(1)!(true);
  expect(await old).toBe('failed');
  expect(await first.approve()).toBe('failed');
  expect(await request({ ...first.turn, expires: second.turn.expires })).toBe('failed');
  for (const change of [{ approvalId: first.turn.approvalId }, { attempt: 1 }, { runId: 'other' },
    { provider: 'chatgpt', operation: 'provider:chatgpt' }, { hash: '0'.repeat(64) }, { expires: 123 }]) {
    expect(await request({ ...second.turn, ...change })).toBe('failed');
  }
  const results = await Promise.all([request(second.turn), request(second.turn)]);
  expect(results.sort()).toEqual(allowed ? ['end', 'failed'] : ['failed', 'failed']);
  expect(stream).toHaveBeenCalledTimes(allowed ? 1 : 0);
});

it('rejects a replay after expiry and normalizes field order before hashing', async () => {
  const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
  onTestFinished(() => { clock.mockRestore(); });
  const { request, stream, input, attempt } = privateChannel(async () => true);
  const first = attempt(1);
  await first.approve();
  clock.mockReturnValue(30_100);
  expect(await request(first.turn)).toBe('failed');
  const second = attempt(2);
  await second.approve();
  expect(await request({ ...second.turn, input: { messages: input.messages, model: input.model, runId: 'r' } }))
    .toBe('end');
  expect(stream).toHaveBeenCalledOnce();
});

it('reads the vault only for a matching turn and keeps the marker out of request bodies and fork replies', async () => {
  const marker = 'SyntheticOnly_8F93B55C';
  const key = 'sk-' + marker;
  const vault = new Vault('/unused', {} as never);
  const read = vi.spyOn(vault, 'read').mockReturnValue(key);
  const auth = new Auth(vault, '/unused', {
    confirm: vi.fn(), readText: vi.fn(), clear: vi.fn(), openExternal: vi.fn(),
  }, async () => ({ OpenAIProvider, CodexProvider, GitHubPullRequestReader }));
  const fetch = vi.fn().mockResolvedValue(new Response([
    { type: 'response.output_text.delta', delta: 's' },
    { type: 'response.output_text.delta', delta: 'k-' + marker },
    { type: 'response.completed', response: { status: 'completed' } },
  ].map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
    headers: { 'content-type': 'text/event-stream' },
  }));
  vi.stubGlobal('fetch', fetch);
  onTestFinished(() => { vi.unstubAllGlobals(); });
  const { attempt, request, replies } = privateChannel(async () => true, auth.stream.bind(auth));
  const { approve, turn } = attempt(1);
  expect(await approve()).toBe('end');
  expect(await request({ ...turn, runId: 'other' })).toBe('failed');
  expect(await request({ ...turn, provider: 'chatgpt', operation: 'provider:chatgpt' })).toBe('failed');
  expect(read).not.toHaveBeenCalled();
  expect(await request(turn)).toBe('end');
  expect(read).toHaveBeenCalledExactlyOnceWith('openai');
  expect(fetch).toHaveBeenCalledExactlyOnceWith('https://api.openai.com/v1/responses', expect.objectContaining({
    redirect: 'error', headers: expect.objectContaining({ Authorization: 'Bearer ' + key }),
  }));
  expect(fetch.mock.calls[0]![1].body).not.toContain(marker);
  expect(JSON.stringify(replies)).not.toContain(marker);
  expect(replies).toContainEqual(expect.objectContaining({ value: { type: 'done', text: '[非表示]' } }));
});

async function buildCore() {
  const directory = mkdtempSync(join(import.meta.dirname, '.fork-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  // CI runs tests before building the sibling packages.
  const root = resolve(import.meta.dirname, '..');
  await build({
    root, configFile: false, logLevel: 'error',
    resolve: { alias: [
      { find: /^\.\.\/\.\.\/\.\.\/packages\/(brain|core-runtime|providers)\/dist\/index\.js$/,
        replacement: resolve(root, '../../packages/$1/src/index.ts') },
    ] },
    // Resolve zod relative to the built shared package, never from an ancestor of the checkout.
    ssr: { external: ['@turnstone/shared'], noExternal: ['yaml'] },
    build: { ssr: join(root, 'src/core.mjs'), outDir: directory, emptyOutDir: false,
      rolldownOptions: { output: { entryFileNames: 'core.mjs' } } },
  });
  return directory;
}

it('connects file Brain, per-attempt consent and scheduled child delivery through a real fork', async () => {
  const directory = await buildCore();
  const child = fork(join(directory, 'core.mjs'), [], { execArgv: [], silent: true });
  const exit = once(child, 'exit');
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
  });
  const approvals: string[] = [];
  const calls: string[] = [];
  const marker = 'SyntheticOnly_8F93B55C';
  let limitedAt = 0;
  const broker: Broker = {
    async approve({ provider }) {
      approvals.push(provider);
      return approvals.length > 1;
    },
    async *stream(provider, input) {
      calls.push(provider + ':' + JSON.stringify(input.messages));
      if (calls.length === 3) {
        yield { type: 'delta', text: 'reply client-' };
        yield { type: 'delta', text: 'secret=' + marker };
        yield { type: 'done', text: 'reply client-secret=' + marker };
        return;
      }
      yield { type: 'delta', text: provider };
      yield { type: 'done', text: provider + ' answer' };
    },
    async *listOpen(repository) {
      yield { repository, number: 1, title: 'List only', author: 'A', body: 'private body', createdAt: 1, updatedAt: 2 };
    },
    async get(repository, number) {
      if (repository === 'example/limited') {
        await new Promise(resolve => setTimeout(resolve, 40));
        limitedAt = Date.now();
        throw Object.assign(new Error('private'), { code: 'rate_limit', retryAfterMs: 300_000 });
      }
      return { repository, number, title: 'Title token=' + marker, author: 'A', body: 'private body', createdAt: 1, updatedAt: 2 };
    },
  };
  const dispose = serve(child, broker);
  const token = randomBytes(32).toString('hex');
  child.send({ type: 'start', token, dataDir: directory });
  const [ready] = await Promise.race([once(child, 'message'), exit]);
  expect(ready).toMatchObject({ type: 'ready', port: expect.any(Number) });
  const endpoint = { token, port: ready.port };
  const base = await callCore(endpoint, 'readBrain', [{ kind: 'shared' }]);
  await callCore(endpoint, 'commitBrain', [{ base, changes: [
    { op: 'put', entry: { id: 'shared', markdown: 'Shared context' } },
  ] }, 'memory']);
  expect(readFileSync(join(directory, 'brain/shared.md'), 'utf8')).toContain('Shared context');
  const input = { name: 'main', model: 'example', instructions: '', provider: 'openai' };
  const parent = await callCore(endpoint, 'createBot', [input, 'parent']);
  const sub = await callCore(endpoint, 'createBot', [{ ...input, provider: 'chatgpt' }, 'child']);
  const { id: threadId } = await callCore(endpoint, 'createThread', [{ botId: parent.id }, 'thread']);
  const run = await callCore(endpoint, 'startRun', [{ threadId, prompt: 'Denied turn' }, 'deny']);
  await vi.waitFor(async () => {
    expect(await callCore(endpoint, 'getRun', [{ runId: run.id }])).toMatchObject({ errorCode: 'approval_denied' });
  }, { timeout: 5000 });
  expect(calls).toHaveLength(0);
  await callCore(endpoint, 'createRoutine', [{
    threadId, childBotId: sub.id, repository: 'example/repo', enabled: true, intervalMs: 60_000,
  }, 'watch']);
  await vi.waitFor(async () => {
    const state = await callCore(endpoint, 'getThread', [{ threadId }]);
    expect(state.delegations).toHaveLength(1);
    expect(state.messages.filter(message => message.role === 'assistant'))
      .toMatchObject([{ content: 'openai answer' }]);
  }, { timeout: 5000 });
  expect(approvals).toEqual(['openai', 'chatgpt', 'openai']);
  expect(calls).toHaveLength(2);
  expect(calls[0]).toMatch(/chatgpt:.*Shared context.*Title/);
  expect(calls[1]).toContain('chatgpt answer');
  expect(calls.join()).not.toMatch(/private body|Denied turn/);
  for (const prompt of ['First', 'Follow up']) {
    const next = await callCore(endpoint, 'startRun', [{ threadId, prompt }, randomUUID()]);
    await vi.waitFor(async () => {
      expect(await callCore(endpoint, 'getRun', [{ runId: next.id }])).toMatchObject({ status: 'succeeded' });
    }, { timeout: 5000 });
  }
  expect(calls[3]).toContain('reply');
  expect(calls.join()).not.toContain(marker);
  const db = new DatabaseSync(join(directory, 'runtime.sqlite'), { readOnly: true });
  try {
    const events = db.prepare('SELECT payload FROM events ORDER BY id').all();
    expect(JSON.stringify(events)).not.toContain(marker);
    expect(events.map(row => JSON.parse(String(row.payload)).text).join('')).not.toContain(marker);
    expect(JSON.stringify(db.prepare('SELECT * FROM messages').all())).not.toContain(marker);
  } finally {
    db.close();
  }
  const now = Date.now();
  const limited = await callCore(endpoint, 'createRoutine', [{
    threadId, childBotId: sub.id, repository: 'example/limited', enabled: true, intervalMs: 60_000,
  }, 'limited']);
  await vi.waitFor(async () => {
    const list = await callCore(endpoint, 'listRoutines', [{}]);
    expect(limitedAt).toBeGreaterThan(now);
    expect(list.find(item => item.id === limited.id)?.nextRunAt).toBeGreaterThanOrEqual(limitedAt + 300_000);
  }, { timeout: 5000 });
  child.send({ type: 'stop' });
  expect(await exit).toEqual([0, null]);
  dispose();
}, 20_000);

it('passes only a missing detail across the private channel and keeps the scan incomplete', async () => {
  const directory = await buildCore();
  const child = fork(join(directory, 'core.mjs'), [], { execArgv: [], silent: true });
  const exit = once(child, 'exit');
  const pr = {
    state: 'open', title: 'Synthetic', body: null, user: { login: 'test' },
    created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
  };
  const reader = new GitHubPullRequestReader({
    async fetch(url) {
      const { pathname } = new URL(url);
      if (pathname.endsWith('/1')) return new Response('private detail error', { status: 404 });
      if (pathname.endsWith('/2')) return Response.json({ ...pr, number: 2 });
      return Response.json([{ ...pr, number: 1 }, { ...pr, number: 2 }]);
    },
  });
  const dispose = serve(child, {
    approve: vi.fn(), stream: vi.fn(), listOpen: reader.listOpen.bind(reader), get: reader.get.bind(reader),
  });
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
    dispose();
  });
  const token = randomBytes(32).toString('hex');
  child.send({ type: 'start', token, dataDir: directory });
  const [ready] = await Promise.race([once(child, 'message'), exit]);
  expect(ready).toMatchObject({ type: 'ready' });
  const endpoint = { token, port: ready.port };
  const bot = { provider: 'mock', name: 'Parent', model: 'test', instructions: '' };
  const parent = await callCore(endpoint, 'createBot', [bot, 'parent']);
  const sub = await callCore(endpoint, 'createBot', [{ ...bot, name: 'Child' }, 'child']);
  const thread = await callCore(endpoint, 'createThread', [{ botId: parent.id }, 'thread']);
  await callCore(endpoint, 'createRoutine', [{
    threadId: thread.id, childBotId: sub.id, enabled: true, intervalMs: 60_000, repository: 'example/watch',
  }, 'watch']);
  const db = new DatabaseSync(join(directory, 'runtime.sqlite'), { readOnly: true });
  try {
    await vi.waitFor(() => {
      expect(db.prepare('SELECT pr_number FROM routine_items').all()).toEqual([{ pr_number: 2 }]);
    }, { timeout: 5000 });
    expect((await callCore(endpoint, 'listRoutines', [{}]))[0]?.lastSuccessAt).toBeNull();
  } finally {
    db.close();
  }
  child.send({ type: 'stop' });
  expect(await exit).toEqual([0, null]);
}, 20_000);

it('shares elapsed limits across Vault recreation, not across profiles or credentials', async () => {
  const root = mkdtempSync(join(tmpdir(), 'vault-rate-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'first'));
  let now = Date.now();
  let elapsed = 0;
  const fetch = vi.fn(async () => Response.json([])).mockResolvedValueOnce(
    new Response(null, { status: 429, headers: { 'retry-after': '120' } }));
  const read = (profile: string, token: string) => new GitHubPullRequestReader({
    now: () => now, elapsed: () => elapsed, token: async () => token,
    cooldown: new Vault(join(root, profile), {} as never).githubCooldown, fetch,
  }).listOpen('a/test', new AbortController().signal).next();
  await expect(read('first', 'synthetic-a')).rejects.toMatchObject({ retryAfterMs: 120_000 });
  now += 8 * 60 * 60_000;
  elapsed = 119_999;
  await expect(read('first', 'synthetic-a')).rejects.toMatchObject({ retryAfterMs: 1 });
  symlinkSync(join(root, 'first'), join(root, 'alias'), 'junction');
  await expect(read('alias', 'synthetic-a')).rejects.toMatchObject({ retryAfterMs: 1 });
  expect(fetch).toHaveBeenCalledOnce();
  expect((await read('second', 'synthetic-a')).done).toBe(true);
  expect((await read('first', 'synthetic-b')).done).toBe(true);
  elapsed++;
  expect((await read('first', 'synthetic-a')).done).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(4);
});

it('shares the Main deadline across a real Core restart, another routine and manual reads', async () => {
  const directory = await buildCore();
  const start = Date.now();
  let now = start;
  const calls: string[] = [];
  const pr = {
    number: 42, state: 'open', title: 'Synthetic', body: 'private', user: { login: 'test' },
    created_at: new Date(start).toISOString(), updated_at: new Date(start).toISOString(),
  };
  class Reader extends GitHubPullRequestReader {
    constructor(options: ConstructorParameters<typeof GitHubPullRequestReader>[0]) {
      super({ ...options, now: () => now, async fetch(url, init) {
        const path = new URL(url).pathname;
        calls.push(init.method + ' ' + path);
        if (calls.length === 2) return new Response(null, { status: 429, headers: { 'retry-after': '120' } });
        return Response.json(path.endsWith('/42') ? pr : [pr]);
      } });
    }
  }
  async function launch() {
    const vault = new Vault(join(directory, 'vault'), {} as never);
    vi.spyOn(vault, 'read').mockReturnValue('synthetic-connection');
    const auth = new Auth(vault, directory, {
      confirm: vi.fn(), readText: vi.fn(), clear: vi.fn(), openExternal: vi.fn(),
    }, async () => ({ GitHubPullRequestReader: Reader, CodexProvider }));
    const child = fork(join(directory, 'core.mjs'), [], { execArgv: [], silent: true });
    const exit = once(child, 'exit');
    const dispose = serve(child, {
      approve: vi.fn(), stream: vi.fn(), listOpen: auth.listOpen.bind(auth), get: auth.getPullRequest.bind(auth),
    });
    onTestFinished(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exit;
      dispose();
    });
    const token = randomBytes(32).toString('hex');
    child.send({ type: 'start', token, dataDir: directory });
    const [ready] = await Promise.race([once(child, 'message'), exit]);
    expect(ready).toMatchObject({ type: 'ready' });
    const endpoint = { token, port: ready.port };
    return {
      auth, endpoint,
      async stop() {
        child.send({ type: 'stop' });
        expect(await exit).toEqual([0, null]);
        dispose();
        await auth.dispose();
      },
    };
  }
  const first = await launch();
  const bot = { provider: 'mock', name: 'Parent', model: 'test', instructions: '' };
  const parent = await callCore(first.endpoint, 'createBot', [bot, 'parent']);
  const sub = await callCore(first.endpoint, 'createBot', [{ ...bot, name: 'Child' }, 'child']);
  const thread = await callCore(first.endpoint, 'createThread', [{ botId: parent.id }, 'thread']);
  const watch = { threadId: thread.id, childBotId: sub.id, enabled: true, intervalMs: 60_000 };
  const routine = await callCore(first.endpoint, 'createRoutine', [{ ...watch, repository: 'a/first' }, 'watch']);
  await vi.waitFor(async () => {
    const [row] = await callCore(first.endpoint, 'listRoutines', [{}]);
    expect(row?.nextRunAt).toBeGreaterThanOrEqual(start + 120_000);
  }, { timeout: 5000 });
  expect(calls).toEqual(['GET /repos/a/first/pulls', 'GET /repos/a/first/pulls/42']);
  await callCore(first.endpoint, 'setRoutineEnabled', [{ routineId: routine.id, enabled: false }, 'off']);
  await first.stop();

  now = start + 119_999;
  const second = await launch();
  const { endpoint } = second;
  await callCore(endpoint, 'setRoutineEnabled', [{ routineId: routine.id, enabled: true }, 'on']);
  const sibling = await callCore(endpoint, 'createRoutine', [{ ...watch, repository: 'a/other' }, 'other']);
  await vi.waitFor(async () => {
    const rows = await callCore(endpoint, 'listRoutines', [{}]);
    expect(rows.map(row => row.nextRunAt)).toEqual([start + 120_000, start + 120_000]);
    expect(rows.map(row => row.lastSuccessAt)).toEqual([null, null]);
  }, { timeout: 5000 });
  const blocked = { code: 'rate_limit', retryAfterMs: 1 };
  await expect(second.auth.listPullRequests('a/preview')).rejects.toMatchObject(blocked);
  await expect(second.auth.getPullRequest('a/preview', 42, AbortSignal.timeout(1000))).rejects.toMatchObject(blocked);
  expect(calls).toHaveLength(2);
  expect((await callCore(endpoint, 'getThread', [{ threadId: thread.id }])).runs).toHaveLength(0);

  now++;
  await callCore(endpoint, 'setRoutineEnabled', [{ routineId: sibling.id, enabled: false }, 'pause']);
  await callCore(endpoint, 'setRoutineEnabled', [{ routineId: sibling.id, enabled: true }, 'resume']);
  await vi.waitFor(async () => {
    const rows = await callCore(endpoint, 'listRoutines', [{}]);
    expect(rows.find(row => row.id === sibling.id)?.lastSuccessAt).toEqual(expect.any(Number));
  }, { timeout: 5000 });
  expect(calls.slice(2)).toEqual(['GET /repos/a/other/pulls', 'GET /repos/a/other/pulls/42']);
  await second.stop();
}, 20_000);
