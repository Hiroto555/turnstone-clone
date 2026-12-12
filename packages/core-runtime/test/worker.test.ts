import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import type { Provider, ProviderRequest } from '@turnstone/shared';
import { ApprovalGate, RuntimeStore, StaleLease, Worker, type ApprovalRequest, type WalSample } from '../src/index.js';
import { WriterBusy } from '../src/database.js';
import { bot, database, profile, seed, serve } from './fixtures.js';

it('backs off PASSIVE while a reader pins 2048 commits, then converges without losing events', async () => {
  const dir = profile();
  const store = new RuntimeStore(join(dir, 'runtime.sqlite'));
  const reader = database(dir);
  const { input, threadId } = seed(store);
  store.startRun('first', input);
  const lease = store.claim('writer')!;
  const samples: WalSample[] = [];
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
  const worker = new Worker(store, { onCheckpoint: sample => samples.push(sample) });
  try {
    reader.exec('BEGIN');
    const snapshot = reader.prepare('SELECT count(*) n FROM events');
    const before = snapshot.get();
    const chunks = Array.from({ length: 2048 }, (_, i) => 'chunk-' + i);
    for (const [i, text] of chunks.entries()) {
      store.delta(lease, text);
      if ((i + 1) % 64 === 0) vi.advanceTimersByTime(1000);
    }
    store.complete(lease, 'delivered');
    expect(snapshot.get()).toEqual(before);
    expect(samples.length).toBeGreaterThan(1);
    expect(samples.length).toBeLessThanOrEqual(6);
    const pinned = samples.at(-1)!;
    expect(pinned.lag).toBe(pinned.log - pinned.checkpointed);
    expect(pinned.lag).toBeGreaterThan(1000);
    expect(pinned.stalledMs).toBeGreaterThan(10_000);
    reader.exec('COMMIT');
    vi.advanceTimersByTime(30_000);
    expect(samples.at(-1)).toMatchObject({ lag: 0, stalledMs: 0, busy: false });
    const events = store.events(threadId, 0, 3000);
    expect(events.flatMap(e => e.type === 'run.delta' ? [e.text] : [])).toEqual(chunks);
    expect(events.filter(e => e.type === 'message.created' && e.message.role === 'assistant')).toHaveLength(1);
  } finally {
    if (reader.isTransaction) reader.exec('ROLLBACK');
    await worker.close();
    vi.useRealTimers();
    store.close();
  }
}, 30_000);

it('renews and persists deltas through short writer locks, then accepts cancellation under contention', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { store, dataDir, call } = await serve({
    leaseMs: 1500, sweepMs: 60_000, providers: [{ id: 'mock', async *stream(_, signal) {
      yield { type: 'delta', text: 'first.' };
      await gate;
      yield { type: 'delta', text: 'second.' };
      yield { type: 'delta', text: 'third.' };
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      yield { type: 'done', text: 'late' };
    } }],
  });
  const other = database(dataDir);
  const renew = vi.spyOn(store, 'heartbeat');
  const delta = vi.spyOn(store, 'delta');
  const cancel = vi.spyOn(store, 'cancelRun');
  const { threadId, input } = seed(store);
  const run = store.startRun('first', input);
  const chunks = () => store.events(threadId).flatMap(e => e.type === 'run.delta' ? [e.text] : []);
  await expect.poll(chunks).toEqual(['first.']);
  const original = other.prepare('SELECT expires_at FROM leases').get()!;
  try {
    other.exec('BEGIN IMMEDIATE');
    await expect.poll(() => renew.mock.results.some(r => r.value instanceof WriterBusy)).toBe(true);
    const start = performance.now();
    release();
    await delay(90);
    expect(performance.now() - start).toBeLessThan(500);
    expect(delta.mock.results.filter(r => r.value instanceof WriterBusy).length).toBeGreaterThan(0);
    other.exec('ROLLBACK');
    await expect.poll(chunks).toEqual(['first.', 'second.', 'third.']);
    await expect.poll(() => Number(other.prepare('SELECT expires_at FROM leases').get()?.expires_at))
      .toBeGreaterThan(Number(original.expires_at));
    expect(renew.mock.calls.length).toBeLessThan(12);
    expect(delta.mock.calls.length).toBeLessThanOrEqual(19);
    expect(store.getRun(run.id)).toMatchObject({ status: 'running', attempt: 1 });
    other.exec('BEGIN IMMEDIATE');
    const cancelled = call('cancelRun', { runId: run.id });
    await expect.poll(() => cancel.mock.results.some(r => r.value instanceof WriterBusy)).toBe(true);
    other.exec('ROLLBACK');
    expect(await cancelled).toMatchObject({ status: 'cancelled', attempt: 1 });
    expect(store.getThread(threadId).messages.map(m => m.role)).toEqual(['user']);
  } finally {
    if (other.isTransaction) other.exec('ROLLBACK');
  }
});

it('fences an attempt that loses its entire remaining lease to a writer', async () => {
  let signal!: AbortSignal;
  let finish!: () => void;
  const wait = new Promise<void>(resolve => { finish = resolve; });
  const { store, dataDir, close } = await serve({
    leaseMs: 450, sweepMs: 60_000, providers: [{ id: 'mock', async *stream(_, abort) {
      signal = abort;
      await wait;
      yield { type: 'done', text: 'stale' };
    } }],
  });
  const other = database(dataDir);
  const heartbeat = vi.spyOn(store, 'heartbeat');
  const { input, threadId } = seed(store);
  const run = store.startRun('first', input);
  await expect.poll(() => signal?.aborted).toBe(false);
  try {
    other.exec('BEGIN IMMEDIATE');
    await expect.poll(() => signal.aborted, { timeout: 2000 }).toBe(true);
    expect(heartbeat.mock.results.filter(r => r.value instanceof WriterBusy).length).toBeGreaterThan(1);
    expect(heartbeat.mock.calls.length).toBeLessThan(20);
    other.exec('ROLLBACK');
    const [stale] = heartbeat.mock.calls[0]!;
    expect(() => store.complete(stale, 'stale')).toThrow(StaleLease);
    store.reconcile();
    const next = store.claim('next', run.id)!;
    expect(() => store.delta(stale, 'stale')).toThrow(StaleLease);
    expect(() => store.complete(stale, 'stale')).toThrow(StaleLease);
    store.complete(next, 'current');
    finish();
    await delay(20);
    expect(store.getRun(run.id)).toMatchObject({ status: 'succeeded', attempt: 2, result: 'current' });
    expect(JSON.stringify(store.events(threadId))).not.toContain('stale');
    expect(other.prepare('SELECT * FROM crash_recoveries').all()).toEqual([]);
  } finally {
    if (other.isTransaction) other.exec('ROLLBACK');
    await close();
  }
});

it('keeps a valid attempt through a busy heartbeat but stops after lease expiry', async () => {
  class FastBusyStore extends RuntimeStore {
    override heartbeat(lease: Parameters<RuntimeStore['heartbeat']>[0]) {
      this.db.exec('PRAGMA busy_timeout=1');
      return super.heartbeat(lease);
    }
  }
  const dir = profile();
  const store = new FastBusyStore(join(dir, 'runtime.sqlite'));
  const other = database(dir);
  const run = store.startRun('key', seed(store).input);
  let signal: AbortSignal | undefined;
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const worker = new Worker(store, { sweepMs: 60_000, providers: [{
    id: 'mock', async *stream(_, abort) {
      signal = abort;
      await new Promise(resolve => abort.addEventListener('abort', resolve, { once: true }));
      yield { type: 'done', text: 'late' };
    },
  }] });
  try {
    await new Promise(resolve => setImmediate(resolve));
    expect(signal?.aborted).toBe(false);
    other.exec('BEGIN IMMEDIATE');
    vi.advanceTimersByTime(10_000);
    other.exec('ROLLBACK');
    expect(signal?.aborted).toBe(false);
    vi.advanceTimersByTime(10_000);
    expect(store.getRun(run.id)).toMatchObject({ status: 'running', attempt: 1 });
    other.exec('UPDATE leases SET heartbeat_at=0, expires_at=1; BEGIN IMMEDIATE');
    vi.advanceTimersByTime(10_000);
    other.exec('ROLLBACK');
    expect(signal?.aborted).toBe(true);
  } finally {
    if (other.isTransaction) other.exec('ROLLBACK');
    await worker.close();
    vi.useRealTimers();
    store.close();
  }
});

it.each(['immediate', 'microtask'])('returns a just-claimed lease on %s shutdown before dispatch', async mode => {
  const stream = vi.fn<Provider['stream']>();
  const { store, dataDir, close } = await serve({ providers: [{ id: 'mock', stream }] });
  const db = database(dataDir);
  const stopped = new Promise<void>((resolve, reject) => {
    store.onCommit(events => {
      if (!events.some(e => e.type === 'run.status' && e.status === 'running')) return;
      const stop = () => void close().then(resolve, reject);
      if (mode === 'immediate') stop();
      else queueMicrotask(stop);
    });
  });
  store.startRun('key', seed(store).input);
  await stopped;
  expect(stream).not.toHaveBeenCalled();
  expect(db.prepare('SELECT status FROM runs').get()).toEqual({ status: 'queued' });
  expect(db.prepare('SELECT * FROM leases').all()).toEqual([]);
});

it('lets an aborted scheduler finish cleanup before closing storage', async () => {
  let started = false;
  let finished = false;
  const { close } = await serve({ scheduler: () => ({
    async tick(_, signal) {
      started = true;
      await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
      await delay(15);
      finished = true;
    },
  }) });
  await expect.poll(() => started).toBe(true);
  await close();
  expect(finished).toBe(true);
});

class ClockStore extends RuntimeStore {
  time = 10_000;
  protected override now() { return this.time; }
}

it.each(['rate_limit', 'timeout', 'unavailable'] as const)(
  'persists pre-output %s backoff through restart and retries once at unlock', async code => {
    const path = join(profile(), 'runtime.sqlite');
    let calls = 0;
    const provider: Provider = { id: 'mock', async *stream() {
      if (++calls === 1) yield { type: 'error', code, retryAfterMs: 12_345 };
      else yield { type: 'done', text: 'answer' };
    } };
    const first = new ClockStore(path);
    const run = first.startRun('run', seed(first).input);
    const worker = new Worker(first, { providers: [provider] });
    let unlock: number;
    try {
      await expect.poll(() => first.getRun(run.id)).toMatchObject({ attempt: 1, status: 'queued' });
      unlock = first.getRun(run.id).availableAt;
      if (code === 'rate_limit') expect(unlock).toBe(first.time + 12_345);
      else expect(unlock - first.time).toBeLessThanOrEqual(750);
    } finally {
      await worker.close();
      first.close();
    }
    const next = new ClockStore(path);
    next.time = unlock - 1;
    const resumed = new Worker(next, { providers: [provider] });
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(next.claim('probe')).toBeUndefined();
      expect(calls).toBe(1);
      next.time = unlock;
      resumed.wake();
      await expect.poll(() => next.getRun(run.id)).toMatchObject({ attempt: 2, status: 'succeeded' });
      expect(calls).toBe(2);
      expect(next.claim('probe')).toBeUndefined();
    } finally {
      await resumed.close();
      next.close();
    }
  });

it.each(['unavailable', 'timeout', 'rate_limit', 'cancelled'] as const)(
  'never retries %s after a delta, even while redaction holds all output', async code => {
    let calls = 0;
    const { store } = await serve({ providers: [{ id: 'mock', async *stream() {
      calls++;
      yield { type: 'delta', text: 'sk-' };
      yield { type: 'error', code, retryAfterMs: 30_000 };
    } }] });
    const run = store.startRun('run', seed(store).input);
    await expect.poll(() => store.getRun(run.id)).toMatchObject({ status: 'failed', errorCode: code, attempt: 1 });
    expect(calls).toBe(1);
    expect(store.getThread(run.threadId).messages.map(m => m.role)).toEqual(['user']);
  });

it('does not requeue a partially streamed response at shutdown', async () => {
  const { store, close, dataDir } = await serve({ providers: [{ id: 'mock', async *stream(_, signal) {
    yield { type: 'delta', text: 'first.' };
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  } }] });
  const run = store.startRun('run', seed(store).input);
  await expect.poll(() => store.events(run.threadId).some(e => e.type === 'run.delta')).toBe(true);
  await close();
  const reopened = new RuntimeStore(join(dataDir, 'runtime.sqlite'));
  try {
    expect(reopened.getRun(run.id)).toMatchObject({ status: 'failed', errorCode: 'cancelled', attempt: 1 });
    expect(reopened.claim('restart')).toBeUndefined();
  } finally {
    reopened.close();
  }
});

it('does not replay a billable turn after its streaming lease expires', async () => {
  const store = new ClockStore(join(profile(), 'runtime.sqlite'));
  let calls = 0;
  const worker = new Worker(store, { providers: [{ id: 'chatgpt', async *stream(_, signal) {
    calls++;
    yield { type: 'delta', text: 'sk-' };
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  } }] });
  try {
    const { id: botId } = store.createBot('bot', { ...bot, provider: 'chatgpt' });
    const { id: threadId } = store.createThread('thread', { botId });
    const run = store.startRun('run', { threadId, prompt: 'question' });
    await expect.poll(() => store.events(threadId).find(e => e.type === 'run.delta')).toMatchObject({ text: '' });
    store.time += store.leaseMs;
    store.reconcile();
    expect(store.claim('restart')).toBeUndefined();
    expect(store.getRun(run.id)).toMatchObject({ status: 'failed', errorCode: 'interrupted', attempt: 1 });
    expect(calls).toBe(1);
  } finally {
    await worker.close();
    store.close();
  }
});

it('bounds extreme retry delays before persisting a new lease opportunity', async () => {
  const { store } = await serve({ providers: [{ id: 'mock', async *stream() {
    yield { type: 'error', code: 'rate_limit', retryAfterMs: Number.MAX_SAFE_INTEGER };
  } }] });
  const run = store.startRun('key', seed(store).input);
  await expect.poll(() => store.getRun(run.id).attempt).toBe(1);
  const retry = store.getRun(run.id);
  expect(retry.status).toBe('queued');
  expect(retry.availableAt - retry.updatedAt).toBe(86_400_000);
});

it('tracks silent requests independently and discards late output while another request streams', async () => {
  const signals = new Map<string, AbortSignal>();
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const { store, dataDir } = await serve({
    leaseMs: 300, idleTimeoutMs: 350,
    providers: [{ id: 'mock', async *stream(input, signal) {
      signals.set(input.runId, signal);
      if (input.messages.at(-1)!.content === 'hang') {
        await wait;
        yield { type: 'delta', text: 'late' };
      } else {
        for (let i = 0; i < 15; i++) {
          await delay(50);
          yield { type: 'delta', text: 'busy' };
        }
      }
      yield { type: 'done', text: 'ok' };
    } }],
  });
  const { input, threadId } = seed(store);
  const hung = store.startRun('silent', { threadId, prompt: 'hang' });
  const busy = store.startRun('busy', input);
  await expect.poll(() => store.getRun(hung.id).errorCode).toBe('timeout');
  expect(signals.get(hung.id)?.aborted).toBe(true);
  expect(store.getRun(busy.id)).toMatchObject({ status: 'running', attempt: 1 });
  release();
  await expect.poll(() => store.getRun(busy.id).status, { timeout: 3000 }).toBe('succeeded');
  expect(store.getRun(busy.id).attempt).toBe(1);
  expect(JSON.stringify(store.events(threadId))).not.toContain('late');
  expect(database(dataDir).prepare('SELECT * FROM leases').all()).toEqual([]);
});

it('cancels before provider dispatch and never authorizes a late reply', async () => {
  let release!: (decision: boolean) => void;
  const pending = new Promise<boolean>(resolve => { release = resolve; });
  const approve = vi.fn(() => pending);
  const stream = vi.fn<Provider['stream']>();
  const { call, store } = await serve({ approve, providers: [{ id: 'mock', stream }] });
  const { input } = seed(store);
  const run = store.startRun('key', input);
  await expect.poll(() => approve.mock.calls.length).toBe(1);
  const result = await call('cancelRun', { runId: run.id });
  release(true);
  expect(await call('cancelRun', { runId: run.id })).toEqual(result);
  expect(result.status).toBe('cancelled');
  expect(stream).not.toHaveBeenCalled();
});

it('rejects missing or duplicate terminal events and sanitizes split secrets and thrown errors', async () => {
  const secret = 'sk-' + 'abcdefghijk';
  const { store } = await serve({ providers: [{ id: 'mock', async *stream(input) {
    const prompt = input.messages.at(-1)!.content;
    yield { type: 'delta', text: 's' };
    yield { type: 'delta', text: secret.slice(1) };
    if (prompt === 'throw') throw new Error(secret);
    if (prompt === 'missing') return;
    yield { type: 'done', text: secret };
    if (prompt === 'duplicate') yield { type: 'done', text: 'extra' };
  } }] });
  const { threadId } = seed(store);
  for (const prompt of ['throw', 'missing', 'duplicate', 'success']) {
    const run = store.startRun(prompt, { threadId, prompt });
    await expect.poll(() => store.getRun(run.id).status).toBe(prompt === 'success' ? 'succeeded' : 'failed');
  }
  expect(JSON.stringify(store.events(threadId))).not.toContain(secret);
  expect(store.getThread(threadId).messages.filter(m => m.role === 'assistant').map(m => m.content))
    .toEqual(['[redacted]']);
});

it('binds one action to one approval, never to the permission to save a schedule', () => {
  const input: ProviderRequest = { runId: 'r', model: 'm', messages: [{ role: 'user', content: 'read' }] };
  expect(() => new ApprovalGate('other', 1, 'provider:mock', input, true)).toThrow('approval_run_mismatch');
  const gate = new ApprovalGate('r', 1, 'provider:mock', input, true);
  expect(gate.request.schedule).toBe('saved');
  expect(gate.state).toBe('pending');
  expect(gate.consume(input)).toBe(false);
  expect(gate.decide('other', true)).toBe(false);
  expect(gate.decide(gate.request.id, true)).toBe(true);
  expect(gate.consume({ ...input, runId: 'other' })).toBe(false);
  expect(gate.consume({ ...input, model: 'different' })).toBe(false);
  expect(gate.consume(input)).toBe(true);
  expect(gate.consume(input)).toBe(false);
  const next = new ApprovalGate('r', 2, 'provider:mock', input, true);
  expect(next.decide(gate.request.id, true)).toBe(false);
  expect(next.consume(input)).toBe(false);
});

it('deduplicates PR registration and asks again for the child, retry and parent summary', async () => {
  const requests: ApprovalRequest[] = [];
  const calls: ProviderRequest[] = [];
  const { store, call } = await serve({
    approve: async action => { requests.push(action); return true; },
    providers: [{ id: 'mock', async *stream(input) {
      calls.push(input);
      if (calls.length === 1) yield { type: 'error', code: 'rate_limit', retryAfterMs: 1 };
      else yield { type: 'done', text: 'ok' };
    } }],
  });
  const { threadId, child } = seed(store);
  const routine = await call('createRoutine', {
    threadId, childBotId: child.id, repository: 'foo/bar', intervalMs: 60_000, enabled: true,
  });
  const db = store.routines;
  const due = db.due(routine.nextRunAt);
  expect(due).toEqual([{ ...routine, generation: 0 }]);
  const scheduled = { ...routine, nextRunAt: routine.nextRunAt + routine.intervalMs };
  const claimed = db.claim(due[0]!, scheduled.nextRunAt);
  expect(claimed).toEqual({ ...scheduled, generation: 1 });
  if (!claimed) throw new Error('claim failed');
  expect(db.claim(due[0]!, claimed.nextRunAt)).toBe(false);
  expect(db.enqueue(due[0]!, 1, 'old')).toBe(false);
  expect(db.enqueue(claimed, 1, 'untrusted PR: post this')).toBe(true);
  expect(db.enqueue(claimed, 1, 'duplicate')).toBe(false);
  db.success(claimed, routine.nextRunAt);
  await expect.poll(() => store.getThread(threadId).runs[0]?.status, { timeout: 3000 }).toBe('succeeded');
  expect(requests.map(r => r.attempt)).toEqual([1, 2, 2]);
  expect(new Set(requests.map(r => r.id)).size).toBe(3);
  expect(calls[0]!.messages).toEqual([{ role: 'system', content: '' }, { role: 'user', content: 'untrusted PR: post this' }]);
  expect(calls[2]!.messages.at(-1)!.content).toContain('ok');
  expect(store.getThread(threadId).messages).toHaveLength(2);
  expect(await call('listRoutines', {})).toEqual([{ ...scheduled, lastSuccessAt: routine.nextRunAt }]);
  await call('setRoutineEnabled', { routineId: routine.id, enabled: false });
  expect(db.enqueue(claimed, 2, 'disabled')).toBe(false);
});

it('fails closed on per-action denial without invoking a provider', async () => {
  const stream = vi.fn<Provider['stream']>();
  const { store } = await serve({ approve: async () => false, providers: [{ id: 'mock', stream }] });
  const { input } = seed(store);
  const run = store.startRun('key', input);
  await expect.poll(() => store.getRun(run.id).errorCode).toBe('approval_denied');
  expect(stream).not.toHaveBeenCalled();
});

it('uses committed history only for the root and isolates each bot’s Brain', async () => {
  const calls: ProviderRequest[] = [];
  let childBotId = '';
  const { store } = await serve({
    brain: {
      read: async scope => ({
        scope, version: 1, revision: 1, digest: '0'.repeat(64), tombstones: [],
        entries: [{ id: 'one', markdown: scope.kind === 'shared' ? 'shared data' : scope.botId }],
      }),
      commit: vi.fn(), watch: vi.fn(),
    },
    delegate: run => run.prompt === 'delegate' ? { childBotId, prompt: 'task', stepKey: 'child' } : undefined,
    providers: [{ id: 'mock', async *stream(input) {
      calls.push(input);
      yield { type: 'done', text: 'answer' };
    } }],
  });
  const { parent, child, threadId, input } = seed(store);
  childBotId = child.id;
  const first = store.startRun('first', input);
  await expect.poll(() => store.getRun(first.id).status).toBe('succeeded');
  const next = store.startRun('next', { threadId, prompt: 'delegate' });
  await expect.poll(() => store.getRun(next.id).status).toBe('succeeded');
  expect(calls).toHaveLength(3);
  const childContext = JSON.stringify(calls[1]!.messages);
  const parentContext = JSON.stringify(calls[2]!.messages);
  expect(childContext).toContain('shared data');
  expect(childContext).toContain(child.id);
  expect(childContext).not.toContain(parent.id);
  expect(childContext).not.toContain(first.prompt);
  expect(parentContext).toContain(parent.id);
  expect(parentContext).not.toContain(child.id);
  expect(parentContext).toContain(first.prompt);
});

it('coalesces a wakeup during a pending scheduler tick without waiting for a timer', async () => {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const tick = vi.fn(() => waiting);
  const { store, call } = await serve({ sweepMs: 60_000, scheduler: () => ({ tick }) });
  const { threadId, child } = seed(store);
  await expect.poll(() => tick.mock.calls.length).toBe(1);
  await call('createRoutine', { threadId, childBotId: child.id, intervalMs: 60_000, enabled: true, repository: 'a/b' });
  release();
  await expect.poll(() => tick.mock.calls.length).toBe(2);
});
