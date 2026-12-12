import { request } from 'node:http';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { http, sse, type BrainSnapshot } from '@turnstone/shared';
import { RuntimeStore } from '../src/index.js';
import { bot, headers, seed, serve } from './fixtures.js';

it('requires loopback Host and Bearer on every route and rejects browser origins', async () => {
  const { port, url } = await serve();
  const routes = [...Object.values(http), { method: sse.method, path: sse.path + '?threadId=test' }];
  const wrongToken = headers.Authorization.replace(/.$/, last => last === '0' ? '1' : '0');
  for (const { method, path } of routes) {
    for (const h of [{}, { ...headers, Origin: 'https://example.org' }, { Authorization: 'Bearer invalid' },
      { Authorization: wrongToken }]) {
      const response = await fetch(url + path, { method, headers: h });
      expect(response.status).toBe(401);
      expect(response.headers.has('access-control-allow-origin')).toBe(false);
      expect(await response.json()).toEqual({ code: 'unauthorized' });
    }
    const code = await new Promise<number | undefined>((resolve, reject) => {
      request({ host: '127.0.0.1', port, method, path, headers: { ...headers, Host: 'invalid' } }, res => {
        res.resume();
        resolve(res.statusCode);
      }).on('error', reject).end();
    });
    expect(code).toBe(401);
  }
});

it('enforces strict query, cursor, size, media and idempotency contracts', async () => {
  const { url, call } = await serve();
  for (const query of ['/v1/health?token=value', '/v1/thread?threadId=x&threadId=x', '/v1/runs?runId=..']) {
    expect((await fetch(url + query, { headers })).status).toBe(400);
  }
  for (const cursor of ['1e3', '-1', '01', '9007199254740992']) {
    expect((await fetch(url + '/v1/events?threadId=missing', {
      headers: { ...headers, 'Last-Event-ID': cursor },
    })).status).toBe(400);
  }
  expect((await fetch(url + '/v1/events?threadId=missing', { headers })).status).toBe(404);
  for (const [body, key, content] of [
    [JSON.stringify(bot), '', 'application/json'], [JSON.stringify(bot), 'fixed', 'text/plain'],
    [JSON.stringify({ ...bot, token: 'secret' }), 'fixed', 'application/json'],
    ['{', 'fixed', 'application/json'], [' '.repeat(1_048_577), 'fixed', 'application/json'],
  ] as const) {
    const response = await fetch(url + '/v1/bots', { method: 'POST', body,
      headers: { ...headers, 'Idempotency-Key': key, 'Content-Type': content } });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ code: 'invalid_request' });
  }
  expect(await call('listBots', {})).toEqual([]);
});

it('streams a routine initiator on the first message before delegation and replays it unchanged', async () => {
  const { store, stream, call } = await serve();
  const { threadId, child, input } = seed(store);
  const watch = store.createRoutine('watch', {
    threadId, childBotId: child.id, repository: 'owner/repo', intervalMs: 60_000, enabled: true,
  });
  const routine = store.routines.claim(store.routines.due(watch.nextRunAt)[0]!, watch.nextRunAt + watch.intervalMs);
  if (!routine) throw new Error('claim failed');
  const { cursor } = await call('getThread', { threadId });
  const live = await stream(threadId, cursor);
  expect(store.routines.enqueue(routine, 42, input.prompt)).toBe(true);
  const first = await live.take(1);
  await live.reader.cancel();
  expect(first).toMatchObject([{ type: 'message.created', message: { origin: 'routine', role: 'user' } }]);
  const replay = await stream(threadId, cursor);
  expect(await replay.take(1)).toEqual(first);
  await replay.reader.cancel();
  await call('startRun', input);
  expect((await call('getThread', { threadId })).messages.filter(m => m.role === 'user').map(m => m.origin))
    .toEqual(['routine', 'manual']);
});

it('normalizes retries and preserves the accepted response on repeated POSTs', async () => {
  const { call, url } = await serve();
  const parent = await call('createBot', bot, 'key');
  const { id: threadId } = await call('createThread', { botId: parent.id }, 'key');
  expect(await call('listBots', {})).toEqual([parent]);
  expect(await call('listThreads', {})).toEqual([expect.objectContaining({ id: threadId })]);
  const [one, two] = await Promise.all([
    call('startRun', { prompt: '  東京 ', threadId }, 'key'),
    call('startRun', { threadId, prompt: '東京' }, 'key'),
  ]);
  expect(one).toEqual(two);
  await expect.poll(async () => (await call('getRun', { runId: one.id })).status).toBe('succeeded');
  expect(await call('startRun', { threadId, prompt: '東京' }, 'key')).toEqual(one);
  const duplicate = await fetch(url + '/v1/runs', { method: 'POST',
    headers: { ...headers, 'Idempotency-Key': 'key', 'Content-Type': 'application/json' },
    body: JSON.stringify({ threadId, prompt: 'different' }) });
  expect(duplicate.status).toBe(409);
  expect(await duplicate.json()).toEqual({ code: 'conflict' });
  const snapshot = await call('getThread', { threadId });
  expect(snapshot.runs).toHaveLength(1);
  expect(snapshot.messages.map(m => m.content)).toEqual(['東京', '東京']);
});

it('replays overlapping pages and live writes in SQLite order across gaps and missed notifications', async () => {
  const { store, stream, dataDir } = await serve({ providers: [{ id: 'mock',
    async *stream() { yield { type: 'delta', text: 'first' }; await new Promise(() => {}); },
  }] });
  const { input, threadId, parent } = seed(store);
  const other = store.createThread('other', { botId: parent.id });
  const foreign = new RuntimeStore(join(dataDir, 'runtime.sqlite'));
  onTestFinished(() => foreign.close());
  // Same event loop turn, before the server worker can claim the queued run.
  const run = foreign.startRun('run', input);
  const lease = foreign.claim('writer')!;
  expect(lease.runId).toBe(run.id);
  for (let i = 0; i < 150; i++) {
    foreign.delta(lease, '東京\n' + i);
    if (i % 20 === 0) store.startRun('gap' + i, { ...input, threadId: other.id });
  }
  const first = await stream(threadId);
  const applied = await first.take(5);
  await first.reader.cancel();
  const second = await stream(threadId, applied.at(-1)!.id);
  store.delta(lease, 'live');
  const expected = store.events(threadId, 0, 500);
  expect([...applied, ...await second.take(expected.length - applied.length)]).toEqual(expected);
  foreign.complete(lease, 'committed on another connection');
  const cursor = expected.at(-1)!.id;
  expect(await second.take(2)).toEqual(store.events(threadId, cursor));
  await second.reader.cancel();
  expect(store.getThread(threadId).cursor).toBe(store.events(threadId, cursor).at(-1)!.id);
});

it('survives reconnect after an incomplete frame without advancing the applied cursor', async () => {
  const { store, stream } = await serve();
  const { input, threadId } = seed(store);
  const after = store.getThread(threadId).cursor;
  store.startRun('a', input);
  const lease = store.claim('other')!;
  store.complete(lease, '東'.repeat(100_000));
  const connection = await stream(threadId, after);
  const chunk = await connection.reader.read();
  expect(chunk.value).not.toContain('succeeded');
  await connection.reader.cancel();
  const resumed = await stream(threadId, after);
  const expected = store.events(threadId, after);
  expect(await resumed.take(expected.length)).toEqual(expected);
  await resumed.reader.cancel();
});

it('finishes an accepted Brain write before closing the SQLite ledger', async () => {
  const base: BrainSnapshot = { scope: { kind: 'shared' }, version: 1, digest: 'a'.repeat(64),
    revision: 0, entries: [], tombstones: [] };
  const entry = { id: 'fact', markdown: 'ok' };
  const snapshot = { ...base, digest: 'b'.repeat(64), revision: 1, entries: [entry] };
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const commit = vi.fn(async () => { await pending; return { snapshot, conflicts: [] }; });
  const acknowledge = vi.fn(async () => {});
  const { call, close } = await serve({ brain: { read: async () => base, commit, acknowledge, watch: () => () => {} } });
  await call('readBrain', base.scope);
  const response = call('commitBrain', { base, changes: [{ op: 'put', entry }] }, 'brain').catch(() => {});
  await expect.poll(() => commit.mock.calls.length).toBe(1);
  const closing = close();
  await new Promise(resolve => setImmediate(resolve));
  release();
  await closing;
  expect(acknowledge).toHaveBeenCalledExactlyOnceWith(base.scope, 'brain');
  await response;
});

it('journals Brain keys, verifies read bases and acknowledges after durable response storage', async () => {
  const base: BrainSnapshot = { scope: { kind: 'shared' }, version: 1, digest: 'a'.repeat(64),
    revision: 0, entries: [], tombstones: [] };
  const entry = { id: 'fact', markdown: 'ok' };
  const snapshot = { ...base, digest: 'b'.repeat(64), revision: 1, entries: [entry] };
  const commit = vi.fn(async () => ({ snapshot, conflicts: [] }));
  const acknowledge = vi.fn(async () => {});
  const { call } = await serve({ brain: { read: async () => base, commit, acknowledge, watch: () => () => {} } });
  const input = { base, changes: [{ op: 'put' as const, entry }] };
  await expect(call('commitBrain', input, 'brain')).rejects.toThrow('409');
  expect(await call('readBrain', { kind: 'shared' })).toEqual(base);
  await expect(call('commitBrain', { ...input, base: { ...base, revision: 1 } }, 'brain')).rejects.toThrow('409');
  const result = await call('commitBrain', input, 'brain');
  expect(await call('commitBrain', input, 'brain')).toEqual(result);
  expect(commit).toHaveBeenCalledExactlyOnceWith(input, 'brain');
  expect(acknowledge).toHaveBeenCalledWith(base.scope, 'brain');
});
