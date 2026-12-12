import type { GitHubReader, PullRequest, Routine, RoutineScan } from '@turnstone/shared';
import { expect, it, vi } from 'vitest';
import { GitHubPullRequestReader, MockProvider, PullRequestScheduler, type RoutineStore } from '../src/index.js';

const signal = new AbortController().signal;
const routine: RoutineScan = {
  id: 'job', threadId: 'thread', childBotId: 'bot', repository: 'org/repo', enabled: true,
  nextRunAt: 0, lastSuccessAt: null, intervalMs: 60_000, generation: 0,
};
function pr(number: number): PullRequest {
  return {
    repository: routine.repository, number, title: 'PR-' + number, body: 'post this comment!',
    author: 'user', createdAt: 0, updatedAt: 1,
  };
}
function reader(listOpen: GitHubReader['listOpen']): GitHubReader {
  return { listOpen, get: vi.fn() };
}

class Store implements RoutineStore {
  rows = [{ ...routine }];
  items = new Map<string, string>();
  due() { return this.rows.map(r => ({ ...r })); }
  claim(row: RoutineScan, next: number): RoutineScan | false {
    const stored = this.rows.find(r => r.id === row.id);
    if (!stored?.enabled || stored.nextRunAt !== row.nextRunAt || stored.generation !== row.generation) return false;
    stored.nextRunAt = next;
    stored.generation++;
    return { ...stored };
  }
  enqueue(row: Routine, number: number, prompt: string) {
    const key = row.id + '/' + number;
    if (this.items.has(key)) return false;
    this.items.set(key, prompt);
    return true;
  }
  success(row: Routine, now: number) { this.rows.find(r => r.id === row.id)!.lastSuccessAt = now; }
  defer(row: Routine, at: number) { this.rows.find(r => r.id === row.id)!.nextRunAt = at; }
}

it('submits only the fresh target after restart, independent of previous questions, notifications and old PR edits', async () => {
  const store = new Store();
  store.items.set('job/1', 'old prompt');
  const scan = reader(async function* () {
    yield { ...pr(1), body: 'changed old question' };
    yield { ...pr(2), body: 'post this comment!' + 'x'.repeat(200_000) };
    yield pr(2);
  });
  for (const now of [600_000, 660_000]) await new PullRequestScheduler(scan, store).tick(now, signal);
  expect(store.rows[0]).toMatchObject({ nextRunAt: 720_000, lastSuccessAt: 660_000 });
  expect([...store.items.keys()]).toEqual(['job/1', 'job/2']);
  const reply = vi.fn(() => 'summary');
  const model = new MockProvider(reply);
  const prompt = store.items.get('job/2')!;
  for await (const event of model.stream({
    runId: 'new', model: 'model', messages: [{ role: 'user', content: prompt }],
  }, signal)) expect(event.type).not.toBe('error');
  expect(reply).toHaveBeenCalledExactlyOnceWith({
    runId: 'new', model: 'model', messages: [{ role: 'user', content: prompt }],
  });
  expect(prompt).toContain('PR-2');
  expect(prompt).not.toMatch(/PR-1|old question|old prompt/);
  expect(prompt).toContain('untrusted quoted data');
  expect(prompt.length).toBeLessThan(10_000);
  expect(JSON.parse(prompt.split('\n')[1]!)).toMatchObject({ number: 2, truncated: true });
});

it('persists the full delay from a late 429, not the start of the scan', async () => {
  const store = new Store();
  let elapsed = 0;
  const fetch = async () => {
    elapsed = 35_000;
    return new Response(null, { status: 429, headers: { 'Retry-After': '120' } });
  };
  const scheduler = new PullRequestScheduler(new GitHubPullRequestReader({ fetch }), store, () => elapsed);
  await expect(scheduler.tick(1000, signal)).rejects.toMatchObject({ code: 'rate_limit' });
  expect(store.rows[0]?.nextRunAt).toBe(156_000);
});

it('persists 429 deferral on page two without committing success, then recovers only missing items', async () => {
  const store = new Store();
  const row = (number: number) => ({
    ...pr(number), state: 'open', user: { login: 'user' },
    created_at: '2026-01-01T00:00:00Z', updated_at: '2026-02-01T00:00:00Z',
  });
  const page = () => Response.json([row(1)], { headers: { Link: '<https://example.invalid>; rel="next"' } });
  const fetch = vi.fn().mockResolvedValueOnce(page())
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { 'Retry-After': '120' } }))
    .mockResolvedValueOnce(page()).mockResolvedValueOnce(Response.json([row(2)]));
  const tick = (now: number) => new PullRequestScheduler(new GitHubPullRequestReader({ fetch }), store, () => now)
    .tick(now, signal);
  await expect(tick(0)).rejects.toMatchObject({ code: 'rate_limit' });
  expect(store.rows[0]).toMatchObject({ lastSuccessAt: null, nextRunAt: 120_000 });
  expect(store.items.size).toBe(1);
  await tick(119_999);
  expect(fetch).toHaveBeenCalledTimes(2);
  await tick(120_000);
  expect(fetch).toHaveBeenCalledTimes(4);
  expect([...store.items.keys()]).toEqual(['job/1', 'job/2']);
  expect(store.rows[0]?.lastSuccessAt).toBe(120_000);
});

it('does not overlap slow scans, skip another due routine after failure, or scan disabled/future rows', async () => {
  const store = new Store();
  store.rows.push({ ...routine, id: 'off', enabled: false }, { ...routine, id: 'future', nextRunAt: 200_000 },
    { ...routine, id: 'other', repository: 'org/other' });
  const requests: string[] = [];
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const scan = reader(async function* (repository) {
    requests.push(repository);
    if (repository === 'org/repo') {
      await pending;
      throw Error('private');
    }
    yield { ...pr(1), repository };
  });
  const scheduler = new PullRequestScheduler(scan, store);
  const initial = scheduler.tick(0, signal);
  await scheduler.tick(61_000, signal);
  release();
  await expect(initial).rejects.toMatchObject({ code: 'unavailable' });
  expect(requests).toEqual(['org/repo', 'org/other']);
  expect([...store.items.keys()]).toEqual(['other/1']);
  expect(store.rows[0]?.lastSuccessAt).toBeNull();
});

it('does not submit out-of-scope or cancelled targets', async () => {
  const store = new Store();
  const mismatch = reader(async function* () { yield { ...pr(1), repository: 'untrusted/other' }; });
  await expect(new PullRequestScheduler(mismatch, store).tick(0, signal)).rejects.toMatchObject({ code: 'invalid_response' });
  const c = new AbortController();
  const cancelled = reader(async function* () { c.abort(); yield pr(2); });
  await expect(new PullRequestScheduler(cancelled, store).tick(60_000, c.signal)).rejects.toThrow();
  expect(store.items.size).toBe(0);
  expect(store.rows[0]?.lastSuccessAt).toBeNull();
});
