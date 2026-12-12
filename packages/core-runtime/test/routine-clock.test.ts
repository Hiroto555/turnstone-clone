import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { PullRequestScheduler } from '../../providers/src/routines.js';
import { RuntimeStore } from '../src/index.js';
import { database, profile, seed } from './fixtures.js';

const minute = 60_000;
const day = 24 * 60 * minute;

function setup() {
  const clock = { now: 1000 };
  class Store extends RuntimeStore {
    protected override now() { return clock.now; }
  }
  const dir = profile();
  const path = join(dir, 'runtime.sqlite');
  const stores = new Set<Store>();
  onTestFinished(() => { for (const store of stores) store.close(); });
  function open() {
    const store = new Store(path);
    stores.add(store);
    return store;
  }
  function restart(store: Store) {
    store.close();
    stores.delete(store);
    return open();
  }
  const store = open();
  const { threadId, child } = seed(store);
  const input = { threadId, childBotId: child.id, repository: 'org/repo', enabled: true, intervalMs: minute };
  const routine = store.createRoutine('watch', input);
  const requests: number[] = [];
  const pr = { repository: input.repository, number: 42, title: 'PR', body: '', author: 'a', createdAt: 0, updatedAt: 0 };
  const tick = (s: Store) => new PullRequestScheduler({
    async *listOpen() {
      requests.push(clock.now);
      yield pr;
    },
    async get() { return pr; },
  }, s.routines).tick(clock.now, new AbortController().signal);
  return { clock, store, dir, input, routine, requests, tick, open, restart };
}

it.each([false, true])('re-arms from a corrected clock only once (restart: %s)', async reopen => {
  const { clock, store, routine, requests, tick, restart } = setup();
  const start = clock.now;
  clock.now += day;
  await tick(store);
  expect(requests).toEqual([start + day]);
  expect(store.listRoutines()[0]?.nextRunAt).toBe(start + day + minute);
  clock.now = start;
  const current = reopen ? restart(store) : store;
  await tick(current);
  expect(current.listRoutines()).toEqual([{ ...routine, nextRunAt: start + minute, lastSuccessAt: start + day }]);
  clock.now += minute - 1;
  const restored = restart(current);
  await tick(restored);
  expect(requests).toEqual([start + day]);
  clock.now++;
  await tick(restored);
  await tick(restored);
  expect(requests).toEqual([start + day, start + minute]);
  expect(restored.getThread(routine.threadId).runs).toHaveLength(1);
  expect(restored.listRoutines()).toEqual([{ ...routine, nextRunAt: start + 2 * minute, lastSuccessAt: clock.now }]);
});

it('fences a scan still in flight on another connection when the base is corrected', () => {
  const { clock, store, open, routine } = setup();
  const peer = open();
  clock.now += day;
  const scan = store.routines.claim(store.routines.due(clock.now)[0]!, clock.now + minute);
  if (!scan) throw new Error('claim failed');
  const future = store.routines.due(scan.nextRunAt)[0]!;
  clock.now -= day;
  expect(peer.routines.due(clock.now)).toEqual([]);
  expect(peer.listRoutines()[0]?.nextRunAt).toBe(clock.now + minute);
  expect(store.routines.enqueue(scan, 42, 'stale')).toBe(false);
  store.routines.success(scan, clock.now + day);
  store.routines.defer(scan, clock.now + day);
  expect(store.routines.claim(future, future.nextRunAt + minute)).toBe(false);
  expect(store.listRoutines()).toEqual([{ ...routine, nextRunAt: clock.now + minute }]);
  clock.now += minute;
  const a = peer.routines.due(clock.now)[0]!;
  const b = store.routines.due(clock.now)[0]!;
  expect(a.generation).toBeGreaterThan(scan.generation);
  expect(a).toEqual(b);
  const winner = peer.routines.claim(a, clock.now + minute);
  if (!winner) throw new Error('reclaim failed');
  expect(store.routines.claim(b, clock.now + minute)).toBe(false);
  expect(peer.routines.enqueue(winner, 42, 'fresh')).toBe(true);
});

it('catches up once after sleeping through many intervals, even with two schedulers', async () => {
  const { clock, store, open, restart, requests, tick } = setup();
  await tick(store);
  requests.length = 0;
  clock.now += day;
  const current = restart(store);
  const peer = open();
  await Promise.all([tick(current), tick(peer)]);
  await tick(restart(current));
  expect(requests).toEqual([clock.now]);
  expect(peer.listRoutines()[0]?.nextRunAt).toBe(clock.now + minute);
});

it('does not scan while paused, including across restart, and resumes once after rollback', async () => {
  const { clock, store, routine, requests, tick, restart } = setup();
  const routineId = routine.id;
  clock.now += day;
  const scan = store.routines.claim(store.routines.due(clock.now)[0]!, clock.now + minute);
  if (!scan) throw new Error('claim failed');
  store.setRoutineEnabled('stop', { routineId, enabled: false });
  clock.now -= day;
  const current = restart(store);
  await tick(current);
  clock.now += day * 2;
  await tick(current);
  expect(requests).toEqual([]);
  current.setRoutineEnabled('start', { routineId, enabled: true });
  clock.now -= day;
  await tick(current);
  await tick(current);
  expect(requests).toEqual([clock.now]);
  expect(current.routines.enqueue(scan, 43, 'stale')).toBe(false);
  expect(current.listRoutines()).toEqual([{ ...routine, lastSuccessAt: clock.now, nextRunAt: scan.nextRunAt }]);
});

it('does not fence a newer scan when another scheduler supplies an old tick', () => {
  const { clock, store, open } = setup();
  const peer = open();
  const stale = clock.now;
  clock.now += minute;
  const scan = store.routines.claim(store.routines.due(clock.now)[0]!, clock.now + minute);
  if (!scan) throw new Error('claim failed');
  expect(peer.routines.due(stale)).toEqual([]);
  expect(store.routines.enqueue(scan, 42, 'still active')).toBe(true);
});

it('keeps a defer even if it equals the original next run, and leaves connection waits alone', () => {
  const { clock, store, restart, input } = setup();
  clock.now += day;
  const scan = store.routines.claim(store.routines.due(clock.now)[0]!, clock.now + minute);
  if (!scan) throw new Error('claim failed');
  store.routines.defer(scan, scan.nextRunAt);
  store.routines.githubCooldown.extend('connection', scan.nextRunAt + minute);
  const fresh = store.createRoutine('other', input);
  clock.now -= day;
  const current = restart(store);
  expect(current.routines.due(clock.now)).toMatchObject([{ id: fresh.id, nextRunAt: clock.now }]);
  expect(current.listRoutines()[0]?.nextRunAt).toBe(scan.nextRunAt);
  expect(current.routines.githubCooldown.read('connection')).toBe(scan.nextRunAt + minute);
});

it.each([false, true])('does not infer a cadence when upgrading (legacy floor: %s)', legacy => {
  const { clock, store, restart, dir, routine } = setup();
  clock.now += day;
  const deadline = clock.now + minute;
  expect(store.routines.claim(store.routines.due(clock.now)[0]!, deadline)).toBeTruthy();
  const db = database(dir);
  db.exec('DROP TABLE routine_cadence');
  if (legacy) db.exec('DROP TABLE legacy_routine_deadlines; DROP TABLE github_cooldowns');
  clock.now -= day;
  const current = restart(store);
  expect(current.routines.due(clock.now)).toEqual([]);
  expect(current.listRoutines()).toEqual([{ ...routine, nextRunAt: deadline }]);
  clock.now = deadline;
  const next = current.routines.claim(current.routines.due(clock.now)[0]!, clock.now + minute);
  if (!next) throw new Error('claim failed');
  clock.now -= day;
  expect(current.routines.due(clock.now)).toEqual([]);
  expect(current.listRoutines()[0]?.nextRunAt).toBe(legacy ? deadline : clock.now + minute);
});
