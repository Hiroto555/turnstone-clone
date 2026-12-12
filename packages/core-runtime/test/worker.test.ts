import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import type { Provider, ProviderRequest } from '@turnstone/shared';
import { ApprovalGate, type ApprovalRequest } from '../src/index.js';
import { database, seed, serve } from './fixtures.js';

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
  const gate = new ApprovalGate('r', 1, 'provider:mock', input, true);
  expect(gate.request.schedule).toBe('saved');
  expect(gate.state).toBe('pending');
  expect(gate.consume(input)).toBe(false);
  expect(gate.decide('other', true)).toBe(false);
  expect(gate.decide(gate.request.id, true)).toBe(true);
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
  expect(db.due(routine.nextRunAt)).toEqual([routine]);
  const claimed = { ...routine, nextRunAt: routine.nextRunAt + routine.intervalMs };
  expect(db.claim(routine, claimed.nextRunAt)).toBe(true);
  expect(db.claim(routine, claimed.nextRunAt)).toBe(false);
  expect(db.enqueue(routine, 1, 'old')).toBe(false);
  expect(db.enqueue(claimed, 1, 'untrusted PR: post this')).toBe(true);
  expect(db.enqueue(claimed, 1, 'duplicate')).toBe(false);
  db.success(claimed, routine.nextRunAt);
  await expect.poll(() => store.getThread(threadId).runs[0]?.status, { timeout: 3000 }).toBe('succeeded');
  expect(requests.map(r => r.attempt)).toEqual([1, 2, 2]);
  expect(new Set(requests.map(r => r.id)).size).toBe(3);
  expect(calls[0]!.messages).toEqual([{ role: 'system', content: '' }, { role: 'user', content: 'untrusted PR: post this' }]);
  expect(calls[2]!.messages.at(-1)!.content).toContain('ok');
  expect(store.getThread(threadId).messages).toHaveLength(2);
  expect(await call('listRoutines', {})).toEqual([{ ...claimed, lastSuccessAt: routine.nextRunAt }]);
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
