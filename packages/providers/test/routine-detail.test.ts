import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { RuntimeStore } from '../../core-runtime/src/index.js';
import { profile, seed } from '../../core-runtime/test/fixtures.js';
import { GitHubPullRequestReader, PullRequestScheduler } from '../src/index.js';

const intervalMs = 60_000;
const repository = 'example/synthetic';
const row = (number: number) => ({
  number, state: 'open', title: 'Synthetic', body: null, user: { login: 'test' },
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
});

function fixture(respond: (number: number, cancel: AbortController) => Response) {
  let now = intervalMs;
  class Store extends RuntimeStore {
    protected override now() { return now; }
    items() {
      return this.db.prepare('SELECT pr_number,run_id FROM routine_items ORDER BY pr_number').all();
    }
  }
  const path = join(profile(), 'runtime.sqlite');
  let store = new Store(path);
  onTestFinished(() => store.close());
  const { threadId, child } = seed(store);
  store.createRoutine('watch', { threadId, childBotId: child.id, repository, intervalMs, enabled: true });
  const requests: number[] = [];
  return {
    requests,
    items: () => store.items(),
    routine: () => store.listRoutines()[0]!,
    restart() {
      store.close();
      store = new Store(path);
    },
    tick(period: number, count = 3) {
      requests.length = 0;
      now = period * intervalMs;
      const cancel = new AbortController();
      const reader = new GitHubPullRequestReader({
        now: () => now,
        async fetch(url, init) {
          expect(init.method).toBe('GET');
          const number = Number(new URL(url).pathname.split('/').pop());
          if (!number) return Response.json(Array.from({ length: count }, (_, i) => row(i + 1)));
          requests.push(number);
          return respond(number, cancel);
        },
      });
      return new PullRequestScheduler(reader, store.routines, () => now).tick(now, cancel.signal);
    },
  };
}

it('registers later PRs despite a persistent detail 404, then recovers only the missing item', async () => {
  let missing = true;
  const scan = fixture(number => number === 2 && missing
    ? new Response('not found', { status: 404 }) : Response.json(row(number)));
  await expect(scan.tick(1)).rejects.toMatchObject({ code: 'invalid_response' });
  expect(scan.requests).toEqual([1, 2, 3]);
  expect(scan.routine().lastSuccessAt).toBeNull();
  const original = scan.items();
  scan.restart();
  await expect(scan.tick(2)).rejects.toMatchObject({ code: 'invalid_response' });
  expect(scan.requests).toEqual([2]);
  expect(scan.routine().lastSuccessAt).toBeNull();
  expect(original.map(item => item.pr_number)).toEqual([1, 3]);
  expect(scan.items()).toEqual(original);

  missing = false;
  await scan.tick(3);
  expect(scan.requests).toEqual([2]);
  expect(scan.items()).toHaveLength(3);
  expect(scan.items()).toEqual(expect.arrayContaining(original));
  expect(scan.routine().lastSuccessAt).toBe(3 * intervalMs);
  await scan.tick(4);
  expect(scan.requests).toEqual([]);
  expect(scan.items()).toHaveLength(3);
});

it('bounds a repository-wide run of detail 404s to two requests', async () => {
  const scan = fixture(() => new Response(null, { status: 404 }));
  await expect(scan.tick(1, 100)).rejects.toMatchObject({ code: 'invalid_response' });
  expect(scan.requests).toEqual([1, 2]);
  expect(scan.items()).toEqual([]);
  expect(scan.routine().lastSuccessAt).toBeNull();
});

it('keeps the previous success time and stops at a malformed detail, not just non-2xx errors', async () => {
  const scan = fixture(() => Response.json({ number: 1 }));
  await scan.tick(1, 0);
  await expect(scan.tick(2)).rejects.toMatchObject({ code: 'invalid_response' });
  expect(scan.requests).toEqual([1]);
  expect(scan.items()).toEqual([]);
  expect(scan.routine().lastSuccessAt).toBe(intervalMs);
});

it.each([
  [401, 'auth_required'], [403, 'auth_required'], [429, 'rate_limit'], [200, 'invalid_response'],
] as const)('stops on HTTP %i after one missing detail, without hiding the failure', async (status, code) => {
  const scan = fixture(number => number === 1 ? new Response(null, { status: 404 })
    : new Response('invalid', { status, headers: status === 429 ? { 'retry-after': '120' } : {} }));
  await expect(scan.tick(1)).rejects.toMatchObject({ code });
  expect(scan.requests).toEqual([1, 2]);
  expect(scan.items()).toEqual([]);
  expect(scan.routine().lastSuccessAt).toBeNull();
  if (status === 429) expect(scan.routine().nextRunAt).toBe(3 * intervalMs);
});

it('does not continue a cancelled scan even if the detail returns 404', async () => {
  const scan = fixture((_, cancel) => {
    cancel.abort();
    return new Response(null, { status: 404 });
  });
  await expect(scan.tick(1)).rejects.toMatchObject({ name: 'AbortError' });
  expect(scan.requests).toEqual([1]);
  expect(scan.routine().lastSuccessAt).toBeNull();
});
