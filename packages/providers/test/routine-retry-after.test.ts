import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { RuntimeStore } from '../../core-runtime/src/index.js';
import { profile, seed } from '../../core-runtime/test/fixtures.js';
import { GitHubPullRequestReader, PullRequestScheduler } from '../src/index.js';

const start = Date.parse('2026-01-01T00:00:00Z');
const repository = 'example/synthetic';
const pr = {
  number: 42, state: 'open', title: 'Synthetic', body: null, user: { login: 'test' },
  created_at: new Date(start).toISOString(), updated_at: new Date(start).toISOString(),
};

describe.each(['list', 'detail'])('GitHub 429 on %s', endpoint => {
  it.each(['same', 'new', 'reopen'])('survives a wall jump and correction: %s Reader', async mode => {
    let elapsed = 0;
    let jump = 0;
    const now = () => start + elapsed + jump;
    class Store extends RuntimeStore {
      protected override now() { return now(); }
    }
    const path = join(profile(), 'runtime.sqlite');
    let store = new Store(path);
    onTestFinished(() => store.close());
    const { threadId, child } = seed(store);
    store.createRoutine('watch', { threadId, childBotId: child.id, repository, enabled: true, intervalMs: 60_000 });
    const signal = new AbortController().signal;
    const calls: string[] = [];
    let limited = false;
    const make = () => new GitHubPullRequestReader({
      now, elapsed: () => elapsed,
      async fetch(url) {
        const kind = new URL(url).pathname.endsWith('/42') ? 'detail' : 'list';
        calls.push(kind);
        if (!limited && kind === endpoint) {
          limited = true;
          return new Response(null, { status: 429, headers: { 'retry-after': '120' } });
        }
        return Response.json(kind === 'list' ? [pr] : pr);
      },
    });
    let reader = make();
    const schedule = () => new PullRequestScheduler(reader, store.routines, () => elapsed);
    let scheduler = schedule();
    const tick = () => scheduler.tick(now(), signal);
    const restart = () => {
      if (mode === 'reopen') {
        store.close();
        store = new Store(path);
      }
      if (mode !== 'same') {
        reader = make();
        scheduler = schedule();
      }
    };
    await expect(tick()).rejects.toMatchObject({ code: 'rate_limit', retryAfterMs: 120_000 });
    const initial = calls.slice();
    jump = 8 * 60 * 60_000;
    elapsed = 1000;
    restart();
    await expect(tick()).rejects.toMatchObject({ code: 'rate_limit', retryAfterMs: 119_000 });
    const claim = vi.spyOn(store.routines, 'claim');
    elapsed++;
    await tick();
    expect(claim).not.toHaveBeenCalled();
    expect(calls).toEqual(initial);
    elapsed = 119_999;
    restart();
    await expect(reader.get(repository, 42, signal, store.routines.githubCooldown))
      .rejects.toMatchObject({ code: 'rate_limit', retryAfterMs: 1 });
    jump = 0;
    await tick();
    expect(calls).toEqual(initial);
    expect(store.listRoutines()[0]).toMatchObject({ nextRunAt: start + 120_000, lastSuccessAt: null });
    elapsed++;
    await tick();
    expect(calls.slice(initial.length)).toEqual(['list', 'detail']);
    expect(store.getThread(threadId).runs).toHaveLength(1);
    expect(store.listRoutines()[0]?.lastSuccessAt).toBe(now());
  });

  it.each([
    { name: 'restart only', toggle: false, reopen: true, refresh: true },
    { name: 'toggle only', toggle: true, reopen: false, refresh: false },
    { name: 'toggle and reopen DB', toggle: true, reopen: true, refresh: false },
    { name: 'toggle and replace Reader', toggle: true, reopen: false, refresh: true },
    { name: 'restart while disabled', toggle: true, reopen: true, refresh: true },
    { name: 'restart after re-enable', toggle: true, reopen: true, refresh: true, after: true },
  ])('makes no request before Retry-After and resumes at expiry: $name',
    async ({ toggle, reopen, refresh, after }) => {
      let now = start;
      // SQLite has its own wall clock. Keep transactions, Reader and scheduler on one timeline.
      class Store extends RuntimeStore {
        protected override now() { return now; }
      }
      const requests: { at: number; endpoint: string }[] = [];
      let limited = false;
      const newReader = () => new GitHubPullRequestReader({
        now: () => now,
        fetch: async (url, init) => {
          expect(init.method).toBe('GET');
          const target = new URL(url).pathname.endsWith('/42') ? 'detail' : 'list';
          requests.push({ at: now - start, endpoint: target });
          if (!limited && target === endpoint) {
            limited = true;
            return new Response(null, { status: 429, headers: { 'Retry-After': '120' } });
          }
          return Response.json(target === 'list' ? [pr] : pr);
        },
      });
      const dir = mkdtempSync(join(tmpdir(), 'routine-retry-'));
      const path = join(dir, 'runtime.sqlite');
      let store = new Store(path);
      let reader = newReader();
      const restart = () => {
        if (reopen) {
          store.close();
          store = new Store(path);
        }
        if (refresh) reader = newReader();
      };
      const tick = () => new PullRequestScheduler(reader, store.routines, () => now)
        .tick(now, new AbortController().signal);
      try {
        const bot = { name: 'Parent', provider: 'mock', model: 'test', instructions: '' } as const;
        const parent = store.createBot('parent', bot);
        const child = store.createBot('child', { ...bot, name: 'Child' });
        const { id: threadId } = store.createThread('thread', { botId: parent.id });
        const { id: routineId } = store.createRoutine('watch', {
          threadId, childBotId: child.id, repository, enabled: true, intervalMs: 60_000,
        });
        await expect(tick()).rejects.toMatchObject({ code: 'rate_limit', retryAfterMs: 120_000 });
        expect(store.listRoutines()[0]).toMatchObject({ nextRunAt: start + 120_000, lastSuccessAt: null });
        const initial = requests.slice();
        now = start + 500;
        if (toggle) store.setRoutineEnabled('stop', { routineId, enabled: false });
        if (!after) restart();
        now = start + 1_000;
        if (toggle) store.setRoutineEnabled('resume', { routineId, enabled: true });
        if (after) restart();

        for (const elapsed of [1_000, 119_999]) {
          now = start + elapsed;
          await tick().catch(error => {
            // The Reader can reject locally without calling fetch.
            expect(error).toMatchObject({ code: 'rate_limit', retryAfterMs: 120_000 - elapsed });
          });
          expect(requests).toEqual(initial);
          expect(store.listRoutines()[0]?.lastSuccessAt).toBeNull();
          expect(store.getThread(threadId).runs).toHaveLength(0);
        }
        now = start + 120_000;
        await tick();
        expect(requests.slice(initial.length)).toEqual([
          { at: 120_000, endpoint: 'list' }, { at: 120_000, endpoint: 'detail' },
        ]);
        expect(store.listRoutines()[0]?.lastSuccessAt).toBe(now);
        expect(store.getThread(threadId).runs).toHaveLength(1);
      } finally {
        store.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

it('merges in-flight limits across Readers but isolates SQLite profiles even on one Reader', async () => {
  const dir = profile();
  const path = join(dir, 'first.sqlite');
  let store = new RuntimeStore(path);
  const other = new RuntimeStore(join(dir, 'other.sqlite'));
  onTestFinished(() => { store.close(); other.close(); });
  let elapsed = 0;
  let now = start;
  const signal = new AbortController().signal;
  const queue: ((seconds: number) => void)[] = [];
  const fetch = vi.fn(async () => {
    if (queue.length >= 3) return Response.json(pr);
    return new Promise<Response>(resolve => queue.push(seconds => {
      resolve(new Response(null, { status: 429, headers: { 'retry-after': String(seconds) } }));
    }));
  });
  const make = () => new GitHubPullRequestReader({ now: () => now, elapsed: () => elapsed, fetch });
  const reader = make();
  const read = (r = make(), db = store) => r.get(repository, 42, signal, db.routines.githubCooldown);
  const pending = [read(reader), read(), read()];
  for (const [index, seconds] of [60, 120, 10].entries()) {
    elapsed = index * 1000;
    now = start + elapsed;
    queue[index]!(seconds);
    await expect(pending[index]).rejects.toMatchObject({ code: 'rate_limit' });
  }
  expect((await read(reader, other)).number).toBe(42);
  store.close();
  store = new RuntimeStore(path);
  now += 8 * 60 * 60_000;
  elapsed = 120_999;
  await expect(read()).rejects.toMatchObject({ code: 'rate_limit', retryAfterMs: 1 });
  expect(fetch).toHaveBeenCalledTimes(4);
  elapsed++;
  expect((await read()).number).toBe(42);
  expect(fetch).toHaveBeenCalledTimes(5);
});

it('persists a late 429 but not the stale scan, and resumes both watches at the longest deadline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'late-rate-'));
  const path = join(dir, 'runtime.sqlite');
  let now = start;
  class Store extends RuntimeStore {
    protected override now() { return now; }
  }
  let store = new Store(path);
  onTestFinished(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const bot = { name: 'Parent', provider: 'mock', model: 'test', instructions: '' } as const;
  const parent = store.createBot('parent', bot);
  const child = store.createBot('child', { ...bot, name: 'Child' });
  const { id: threadId } = store.createThread('thread', { botId: parent.id });
  const watch = { threadId, childBotId: child.id, repository, enabled: true, intervalMs: 600_000 };
  const { id: routineId } = store.createRoutine('watch', watch);
  const signal = new AbortController().signal;
  function pendingResponse() {
    let resolve!: (response: Response) => void;
    const promise = new Promise<Response>(done => { resolve = done; });
    return { promise, resolve };
  }
  const pending = pendingResponse();
  const shorter = pendingResponse();
  const fetch = vi.fn(async () => Response.json([]))
    .mockReturnValueOnce(pending.promise).mockReturnValueOnce(shorter.promise);
  const reader = () => new GitHubPullRequestReader({ now: () => now, fetch });
  const tick = () => new PullRequestScheduler(reader(), store.routines, () => now).tick(now, signal);
  const old = tick();
  const concurrent = reader().get(repository, 42, signal, store.routines.githubCooldown);
  expect(fetch).toHaveBeenCalledTimes(2);
  now += 1000;
  store.setRoutineEnabled('off', { routineId, enabled: false });
  const fresh = store.setRoutineEnabled('on', { routineId, enabled: true });
  now += 4000;
  pending.resolve(new Response(null, { status: 429, headers: { 'retry-after': '120' } }));
  await expect(old).rejects.toMatchObject({ code: 'rate_limit' });
  now += 1000;
  shorter.resolve(new Response(null, { status: 429, headers: { 'retry-after': '10' } }));
  await expect(concurrent).rejects.toMatchObject({ code: 'rate_limit' });
  store.close();
  store = new Store(path);
  expect(store.listRoutines()).toEqual([fresh]);
  expect(store.getThread(threadId).runs).toEqual([]);
  store.createRoutine('sibling', { ...watch, repository: 'example/other' });
  now = start + 124_999;
  await expect(tick()).rejects.toMatchObject({ code: 'rate_limit', retryAfterMs: 1 });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(store.listRoutines().map(r => r.nextRunAt)).toEqual([now + 1, now + 1]);
  now++;
  await tick();
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(store.listRoutines().map(r => r.lastSuccessAt)).toEqual([now, now]);
});

it('checks the same credential on later pages and isolates a replacement credential', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'connection-rate-'));
  const store = new RuntimeStore(join(dir, 'runtime.sqlite'));
  onTestFinished(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const signal = new AbortController().signal;
  const fetch = vi.fn(async () => Response.json([]))
    .mockResolvedValueOnce(Response.json([pr], { headers: { link: '<ignored>; rel="next"' } }))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'retry-after': '120' } }));
  const reader = (key: string) => new GitHubPullRequestReader({
    now: () => start, token: async () => key, fetch, cooldown: store.routines.githubCooldown,
  });
  const pages = reader('synthetic-a').listOpen(repository, signal);
  expect((await pages.next()).value).toMatchObject({ number: 42 });
  await expect(reader('synthetic-a').get(repository, 42, signal)).rejects.toMatchObject({ code: 'rate_limit' });
  await expect(pages.next()).rejects.toMatchObject({ code: 'rate_limit' });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect((await reader('synthetic-b').listOpen(repository, signal).next()).done).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('uses server time for reset and elapsed time against a forward wall-clock correction', async () => {
  let now = start + 90_000;
  let elapsed = 0;
  const fetch = vi.fn(async () => Response.json(pr)).mockResolvedValueOnce(new Response(null, {
    status: 429, headers: {
      date: new Date(start).toUTCString(), 'retry-after': '5', 'x-ratelimit-remaining': '0',
      'x-ratelimit-reset': String(start / 1000 + 120),
    },
  }));
  const reader = new GitHubPullRequestReader({ fetch, now: () => now, elapsed: () => elapsed });
  const read = () => reader.get(repository, 42, new AbortController().signal);
  await expect(read()).rejects.toMatchObject({ code: 'rate_limit', retryAfterMs: 120_000 });
  now += 8 * 60 * 60_000;
  elapsed = 119_999;
  await expect(read()).rejects.toMatchObject({ code: 'rate_limit', retryAfterMs: 1 });
  expect(fetch).toHaveBeenCalledOnce();
  elapsed++;
  expect((await read()).number).toBe(42);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('retains a 429 delivered after the caller has already cancelled its read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cancelled-rate-'));
  const store = new RuntimeStore(join(dir, 'runtime.sqlite'));
  onTestFinished(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const cancel = new AbortController();
  let respond!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { respond = resolve; });
  const fetch = vi.fn(async () => Response.json(pr)).mockReturnValueOnce(pending);
  const reader = () => new GitHubPullRequestReader({
    now: () => start, fetch, cooldown: store.routines.githubCooldown,
  });
  const request = reader().get(repository, 42, cancel.signal);
  cancel.abort();
  await expect(request).rejects.toMatchObject({ code: 'cancelled' });
  respond(new Response(null, { status: 429, headers: { 'retry-after': '120' } }));
  await pending;
  await expect(reader().get(repository, 42, new AbortController().signal))
    .rejects.toMatchObject({ code: 'rate_limit', retryAfterMs: 120_000 });
  expect(fetch).toHaveBeenCalledOnce();
});
