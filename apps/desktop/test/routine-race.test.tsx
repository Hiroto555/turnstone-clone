import type { Bot, Routine } from '@turnstone/shared';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';
import type { WorkspaceBridge } from '../src/bridge.js';
import {
  createRetryWindow, createRoutineStore, Routines, syncRetryWindow, watchRetryWindow,
  type RetryHost, type RetryWindow, type RoutineListState,
} from '../src/Routines.js';
import type { Conversation } from '../src/thread.js';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function makeRoutine(overrides: Partial<Routine> = {}): Routine {
  return {
    id: 'routine-1',
    threadId: 'thread-1',
    childBotId: 'bot-child',
    repository: 'acme/demo',
    intervalMs: 15 * 60_000,
    enabled: true,
    nextRunAt: 1_000_000,
    lastSuccessAt: null,
    ...overrides,
  };
}

function createMockHost() {
  const focusListeners = new Set<() => void>();
  const visibilityListeners = new Set<() => void>();
  const host: RetryHost = {
    setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms) as unknown as number,
    clearTimeout: id => globalThis.clearTimeout(id as unknown as ReturnType<typeof setTimeout>),
    setInterval: (fn, ms) => globalThis.setInterval(fn, ms) as unknown as number,
    clearInterval: id => globalThis.clearInterval(id as unknown as ReturnType<typeof setInterval>),
    addEventListener: (_type, fn) => { focusListeners.add(fn); },
    removeEventListener: (_type, fn) => { focusListeners.delete(fn); },
  };
  const doc = {
    addEventListener: (_type: string, fn: EventListenerOrEventListenerObject) => {
      if (typeof fn === 'function') visibilityListeners.add(() => fn(new Event('visibilitychange')));
    },
    removeEventListener: (_type: string, fn: EventListenerOrEventListenerObject) => {
      void fn;
      visibilityListeners.clear();
    },
  };
  return {
    host,
    doc,
    focus: () => { for (const fn of focusListeners) fn(); },
    visibilityChange: () => { for (const fn of visibilityListeners) fn(); },
    listenerCount: () => focusListeners.size + visibilityListeners.size,
  };
}

it('prevents stale listRoutines responses from clobbering a newly created routine', async () => {
  const firstList = deferred<Routine[]>();
  const overlapList = deferred<Routine[]>();
  const freshList = deferred<Routine[]>();
  const createReq = deferred<Routine>();
  const created = makeRoutine({ id: 'new-1', repository: 'acme/new' });
  const updated = makeRoutine({ id: 'new-1', repository: 'acme/new', lastSuccessAt: 2_000_000 });
  const otherThread = makeRoutine({ id: 'other-1', threadId: 'thread-other', repository: 'acme/other' });

  const listRoutines = vi.fn<WorkspaceBridge['listRoutines']>()
    .mockReturnValueOnce(firstList.promise)
    .mockReturnValueOnce(overlapList.promise)
    .mockReturnValueOnce(freshList.promise);
  const createRoutine = vi.fn<WorkspaceBridge['createRoutine']>().mockReturnValueOnce(createReq.promise);
  const setRoutineEnabled = vi.fn<WorkspaceBridge['setRoutineEnabled']>();

  let latest: RoutineListState = { routines: [], failed: false };
  const store = createRoutineStore({ listRoutines, createRoutine, setRoutineEnabled }, 'thread-1', next => {
    latest = next;
  });

  const load1 = store.load();
  const creating = store.create({
    childBotId: created.childBotId, threadId: created.threadId,
    repository: created.repository, intervalMs: created.intervalMs, enabled: true,
  }, 'create-key-1');
  // A second poll begins while createRoutine is still in flight on the server.
  const load2 = store.load();

  createReq.resolve(created);
  await creating;
  expect(latest).toEqual({ routines: [created], failed: false });

  // Both pre-commit listRoutines responses settle late with stale empty data.
  firstList.resolve([]);
  overlapList.resolve([otherThread]);
  await Promise.all([load1, load2]);
  expect(latest).toEqual({ routines: [created], failed: false });

  // A subsequent poll started after creation updates normally and filters by threadId.
  const load3 = store.load();
  freshList.resolve([updated, otherThread]);
  await load3;
  expect(latest).toEqual({ routines: [updated], failed: false });
});

it('prevents stale listRoutines responses from clobbering a toggled routine', async () => {
  const initial = makeRoutine({ id: 'r-1', enabled: true });
  const paused = makeRoutine({ id: 'r-1', enabled: false });
  const refreshed = makeRoutine({ id: 'r-1', enabled: false, lastSuccessAt: 3_000_000 });

  const pollBeforeToggle = deferred<Routine[]>();
  const pollDuringToggle = deferred<Routine[]>();
  const toggleReq = deferred<Routine>();

  const listRoutines = vi.fn<WorkspaceBridge['listRoutines']>()
    .mockResolvedValueOnce([initial])
    .mockReturnValueOnce(pollBeforeToggle.promise)
    .mockReturnValueOnce(pollDuringToggle.promise)
    .mockResolvedValueOnce([refreshed]);
  const createRoutine = vi.fn<WorkspaceBridge['createRoutine']>();
  const setRoutineEnabled = vi.fn<WorkspaceBridge['setRoutineEnabled']>().mockReturnValueOnce(toggleReq.promise);

  let latest: RoutineListState = { routines: [], failed: false };
  const store = createRoutineStore({ listRoutines, createRoutine, setRoutineEnabled }, 'thread-1', next => {
    latest = next;
  });

  await store.load();
  expect(latest).toEqual({ routines: [initial], failed: false });

  const stale1 = store.load();
  const toggling = store.setEnabled(initial, false, 'toggle-key-1');
  const stale2 = store.load();

  toggleReq.resolve(paused);
  await toggling;
  expect(latest).toEqual({ routines: [paused], failed: false });

  pollBeforeToggle.resolve([initial]);
  pollDuringToggle.resolve([initial]);
  await Promise.all([stale1, stale2]);
  expect(latest).toEqual({ routines: [paused], failed: false });

  await store.load();
  expect(latest).toEqual({ routines: [refreshed], failed: false });
});

it('ignores stale listRoutines failures after create, toggle, or a newer load', async () => {
  const initialFail = deferred<Routine[]>();
  const postToggleFail = deferred<Routine[]>();
  const overlapSlowFail = deferred<Routine[]>();
  const overlapFastOk = deferred<Routine[]>();

  const r1 = makeRoutine({ id: 'r-1', enabled: true });
  const r1Off = makeRoutine({ id: 'r-1', enabled: false });

  const listRoutines = vi.fn<WorkspaceBridge['listRoutines']>()
    .mockReturnValueOnce(initialFail.promise)
    .mockReturnValueOnce(postToggleFail.promise)
    .mockReturnValueOnce(overlapSlowFail.promise)
    .mockReturnValueOnce(overlapFastOk.promise);
  const createRoutine = vi.fn<WorkspaceBridge['createRoutine']>().mockResolvedValueOnce(r1);
  const setRoutineEnabled = vi.fn<WorkspaceBridge['setRoutineEnabled']>().mockResolvedValueOnce(r1Off);

  let latest: RoutineListState = { routines: [], failed: false };
  const store = createRoutineStore({ listRoutines, createRoutine, setRoutineEnabled }, 'thread-1', next => {
    latest = next;
  });

  // 1. Stale initial list failure after createRoutine succeeds.
  const load1 = store.load();
  await store.create({
    childBotId: r1.childBotId, threadId: r1.threadId,
    repository: r1.repository, intervalMs: r1.intervalMs, enabled: true,
  }, 'k1');
  initialFail.reject(new Error('stale initial failure'));
  await load1;
  expect(latest).toEqual({ routines: [r1], failed: false });

  // 2. Stale poll failure after setRoutineEnabled succeeds.
  const load2 = store.load();
  await store.setEnabled(r1, false, 'k2');
  postToggleFail.reject(new Error('stale toggle failure'));
  await load2;
  expect(latest).toEqual({ routines: [r1Off], failed: false });

  // 3. Earlier poll fails while a newer poll is in flight and later succeeds.
  const load3 = store.load();
  const load4 = store.load();
  overlapSlowFail.reject(new Error('superseded failure'));
  await load3;
  expect(latest.failed).toBe(false);
  overlapFastOk.resolve([r1Off]);
  await load4;
  expect(latest).toEqual({ routines: [r1Off], failed: false });
});

it('handles out-of-order overlapping listRoutines responses and keeps the store usable after errors', async () => {
  const slowOk = deferred<Routine[]>();
  const fastOk = deferred<Routine[]>();
  const slowStaleOk = deferred<Routine[]>();
  const fastFail = deferred<Routine[]>();
  const recoveryOk = deferred<Routine[]>();

  const r1On = makeRoutine({ id: 'r-1', enabled: true });
  const r1Off = makeRoutine({ id: 'r-1', enabled: false });
  const r2 = makeRoutine({ id: 'r-2', repository: 'acme/second' });

  const listRoutines = vi.fn<WorkspaceBridge['listRoutines']>()
    .mockReturnValueOnce(slowOk.promise)
    .mockReturnValueOnce(fastOk.promise)
    .mockReturnValueOnce(slowStaleOk.promise)
    .mockReturnValueOnce(fastFail.promise)
    .mockReturnValueOnce(recoveryOk.promise);
  const createRoutine = vi.fn<WorkspaceBridge['createRoutine']>()
    .mockRejectedValueOnce(new Error('transient create error'))
    .mockResolvedValueOnce(r2);
  const setRoutineEnabled = vi.fn<WorkspaceBridge['setRoutineEnabled']>();

  let latest: RoutineListState = { routines: [], failed: false };
  const store = createRoutineStore({ listRoutines, createRoutine, setRoutineEnabled }, 'thread-1', next => {
    latest = next;
  });

  // Out-of-order success: #2 settles before #1; #1 must not overwrite #2.
  const p1 = store.load();
  const p2 = store.load();
  fastOk.resolve([r1Off]);
  await p2;
  expect(latest).toEqual({ routines: [r1Off], failed: false });
  slowOk.resolve([r1On]);
  await p1;
  expect(latest).toEqual({ routines: [r1Off], failed: false });

  // Out-of-order failure vs stale success: #4 fails before #3 resolves; #3 must not clear failure or clobber data.
  const p3 = store.load();
  const p4 = store.load();
  fastFail.reject(new Error('latest poll failed'));
  await p4;
  expect(latest).toEqual({ routines: [r1Off], failed: true });
  slowStaleOk.resolve([r1On]);
  await p3;
  expect(latest).toEqual({ routines: [r1Off], failed: true });

  // Store remains usable while failed: failed mutation propagates cleanly, retry succeeds, next poll clears error.
  await expect(store.create({
    childBotId: r2.childBotId, threadId: r2.threadId,
    repository: r2.repository, intervalMs: r2.intervalMs, enabled: true,
  }, 'k-retry')).rejects.toThrow('transient create error');
  await store.create({
    childBotId: r2.childBotId, threadId: r2.threadId,
    repository: r2.repository, intervalMs: r2.intervalMs, enabled: true,
  }, 'k-retry');
  expect(latest).toEqual({ routines: [r1Off, r2], failed: true });

  const p5 = store.load();
  recoveryOk.resolve([r1Off, r2]);
  await p5;
  expect(latest).toEqual({ routines: [r1Off, r2], failed: false });

  // Dispose fences any late responses or mutations.
  const lateLoad = deferred<Routine[]>();
  const lateCreate = deferred<Routine>();
  listRoutines.mockReturnValueOnce(lateLoad.promise);
  createRoutine.mockReturnValueOnce(lateCreate.promise);
  const p6 = store.load();
  const pendingCreate = store.create({
    childBotId: r2.childBotId, threadId: r2.threadId,
    repository: 'acme/late', intervalMs: r2.intervalMs, enabled: true,
  }, 'k-late');
  store.dispose();
  lateLoad.reject(new Error('after dispose'));
  lateCreate.resolve(makeRoutine({ id: 'r-late', repository: 'acme/late' }));
  await Promise.all([p6, pendingCreate]);
  expect(latest).toEqual({ routines: [r1Off, r2], failed: false });
});

it('keeps retry cooldown active and re-projects the displayed time across forward clock jumps', async () => {
  vi.useFakeTimers();
  const start = Date.parse('2026-12-13T10:00:00Z');
  vi.setSystemTime(start);

  const mock = createMockHost();
  let current: RetryWindow | undefined = createRetryWindow(120_000);
  expect(current).toBeDefined();
  expect(current!.at).toBe(start + 120_000);

  let updates = 0;
  const stop = watchRetryWindow(current!.until, update => {
    const next = update(current);
    if (next !== current) {
      current = next;
      updates++;
    }
  }, mock.host, mock.doc);

  // Normal elapsed time without clock jump does not jitter or trigger spurious re-renders.
  await vi.advanceTimersByTimeAsync(5_000);
  expect(current?.at).toBe(start + 120_000);
  expect(updates).toBe(0);

  // System clock jumps forward +8 hours; focus must NOT expire the cooldown early or show a past time.
  const jumpedForward = start + 8 * 60 * 60_000 + 5_000;
  vi.setSystemTime(jumpedForward);
  mock.focus();
  expect(current).toBeDefined();
  expect(current!.at).toBe(jumpedForward + 115_000);
  expect(current!.at).toBeGreaterThan(Date.now());

  // Even a sub-second forward nudge past retry.at never leaves retry.at <= now.
  const nudged = syncRetryWindow({ until: 10_000, at: 50_000 }, 50_200, 9_500);
  expect(nudged).toEqual({ until: 10_000, at: 50_700 });

  // Cooldown stays active until 120,000ms of monotonic time have elapsed, then expires cleanly.
  await vi.advanceTimersByTimeAsync(114_999);
  expect(current).toBeDefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(current).toBeUndefined();
  stop();
  expect(mock.listenerCount()).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('re-projects retry UI after backward clock jumps and expires on monotonic schedule without hanging', async () => {
  vi.useFakeTimers();
  const start = Date.parse('2026-12-13T10:00:00Z');
  vi.setSystemTime(start);

  expect(createRetryWindow(0)).toBeUndefined();
  expect(createRetryWindow(-10)).toBeUndefined();
  expect(createRetryWindow(Number.NaN)).toBeUndefined();

  const mock = createMockHost();
  let current: RetryWindow | undefined = createRetryWindow(120_000);
  const stop = watchRetryWindow(current!.until, update => {
    current = update(current);
  }, mock.host, mock.doc);

  // Move wall clock backward by 24 hours after 5s elapsed; periodic sync updates estimate without focus.
  await vi.advanceTimersByTimeAsync(5_000);
  const rolledBack = start - 24 * 60 * 60_000 + 5_000;
  vi.setSystemTime(rolledBack);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(current).toBeDefined();
  expect(Date.now()).toBe(rolledBack + 1_000);
  expect(current!.at).toBe(Date.now() + 114_000);

  // Returning the clock forward updates immediately on visibilitychange too.
  vi.setSystemTime(start + 6_000);
  mock.visibilityChange();
  expect(current).toBeDefined();
  expect(current!.at).toBe(start + 120_000);

  // Roll back again and verify the timer still expires at 120s elapsed, not 24 hours later.
  vi.setSystemTime(start - 24 * 60 * 60_000 + 6_000);
  await vi.advanceTimersByTimeAsync(113_999);
  expect(current).toBeDefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(current).toBeUndefined();

  // Direct sync check: once monotonic time reaches until, focus expires even if wall clock is 24h behind.
  const expired = syncRetryWindow({ until: 10_000, at: start + 10_000 }, start - 86_400_000, 10_000);
  expect(expired).toBeUndefined();

  stop();
  expect(mock.listenerCount()).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps the Routines component usable during initial SSR render', () => {
  const parent: Bot = { id: 'a', name: 'Parent', instructions: '', model: 'mock', provider: 'mock', createdAt: 0 };
  const child: Bot = { ...parent, id: 'b', name: 'Child' };
  const thread: Conversation = {
    thread: { id: 't', botId: 'a', createdAt: 1 },
    messages: [],
    runs: [],
    delegations: [],
    drafts: new Map(),
    cursor: 0,
  };
  const html = render(<Routines api={{} as WorkspaceBridge} thread={thread} bots={[parent, child]} openChat={vi.fn()}/>);
  expect(html).toContain('PR 一覧を取得');
  expect(html).toContain('監視を設定');
  expect(html).not.toContain('定期実行を取得できませんでした。');
});
