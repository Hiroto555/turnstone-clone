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
  const pages: number[] = [];
  return {
    requests,
    pages,
    items: () => store.items(),
    routine: () => store.listRoutines()[0]!,
    restart() {
      store.close();
      store = new Store(path);
    },
    tick(period: number, open: number | number[] = 3, listStatus = 200) {
      requests.length = 0;
      pages.length = 0;
      const numbers = typeof open === 'number' ? Array.from({ length: open }, (_, i) => i + 1) : open;
      now = period * intervalMs;
      const cancel = new AbortController();
      const reader = new GitHubPullRequestReader({
        now: () => now,
        async fetch(url, init) {
          expect(init.method).toBe('GET');
          const { pathname, searchParams } = new URL(url);
          const number = Number(pathname.split('/').pop());
          if (!number) {
            const page = Number(searchParams.get('page'));
            pages.push(page);
            if (listStatus !== 200) return new Response(null, { status: listStatus });
            const headers = page * 100 < numbers.length ? { link: '<ignored>; rel="next"' } : {};
            return Response.json(numbers.slice((page - 1) * 100, page * 100).map(row), { headers });
          }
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

it('reaches unseen details beyond two persistent 404s across restarts and later additions', async () => {
  const missing = new Set([2, 4]);
  const scan = fixture(number => missing.has(number)
    ? new Response(null, { status: 404 }) : Response.json(row(number)));
  await scan.tick(1, 0);
  const attempts: number[][] = [];
  for (const period of [2, 3, 4, 5]) {
    scan.restart();
    await expect(scan.tick(period, period < 4 ? 6 : 7)).rejects.toMatchObject({ code: 'invalid_response' });
    attempts.push([...scan.requests]);
    expect(scan.requests.filter(number => missing.has(number))).toHaveLength(2);
    expect(missing.has(scan.requests.at(-1)!)).toBe(true);
    expect(scan.routine().lastSuccessAt).toBe(intervalMs);
  }
  expect(attempts).toEqual([[1, 2, 3, 4], [5, 6, 2, 4], [7, 2, 4], [2, 4]]);
  const original = scan.items();
  expect(original.map(item => item.pr_number)).toEqual([1, 3, 5, 6, 7]);
  missing.clear();
  scan.restart();
  await scan.tick(6, 7);
  expect(scan.requests).toEqual([2, 4]);
  expect(scan.items()).toHaveLength(7);
  expect(scan.items()).toEqual(expect.arrayContaining(original));
  expect(scan.routine().lastSuccessAt).toBe(6 * intervalMs);
});

it.each([
  { count: 3, missing: [1, 2], pages: [1] },
  { count: 4, missing: [1, 3], pages: [1] },
  { count: 101, missing: [99, 100], pages: [1, 2, 1] },
])('rotates a single fresh listing across $count PRs without re-fetching pages', async ({ count, missing, pages }) => {
  const scan = fixture(number => missing.includes(number)
    ? new Response(null, { status: 404 }) : Response.json(row(number)));
  await expect(scan.tick(1, count)).rejects.toMatchObject({ code: 'invalid_response' });
  expect(scan.pages).toEqual(pages);
  expect(scan.requests).toEqual(Array.from({ length: count - 1 }, (_, i) => i + 1));
  const original = scan.items();
  scan.restart();
  await scan.tick(1.5, count);
  expect(scan.pages).toEqual([]);
  expect(scan.requests).toEqual([]);
  await expect(scan.tick(2, count)).rejects.toMatchObject({ code: 'invalid_response' });
  expect(scan.pages).toEqual(pages);
  expect(scan.requests).toEqual([count, ...missing]);
  expect(scan.items()).toEqual([...original, expect.objectContaining({ pr_number: count })]);
  expect(scan.routine().lastSuccessAt).toBeNull();
});

it('rotates repeatedly, wraps at the end and never requests a closed anchor', async () => {
  const scan = fixture(number => number === 8 || number === 9
    ? Response.json(row(number)) : new Response(null, { status: 404 }));
  for (const [i, requests] of [[1, 2], [3, 4], [5, 6], [7, 8, 1]].entries()) {
    scan.restart();
    await expect(scan.tick(i + 1, 8)).rejects.toMatchObject({ code: 'invalid_response' });
    expect(scan.requests).toEqual(requests);
    expect(scan.pages).toEqual([1]);
    expect(scan.routine().lastSuccessAt).toBeNull();
  }
  scan.restart();
  await scan.tick(5, [8, 9]);
  expect(scan.requests).toEqual([9]);
  expect(scan.items().map(item => item.pr_number)).toEqual([8, 9]);
  expect(scan.routine().lastSuccessAt).toBe(5 * intervalMs);
});

it.each([401, 403, 404])('does not use stored numbers when a fresh listing fails with %i', async status => {
  const scan = fixture(() => new Response(null, { status: 404 }));
  await expect(scan.tick(1)).rejects.toMatchObject({ code: 'invalid_response' });
  scan.restart();
  await expect(scan.tick(2, 3, status)).rejects.toMatchObject({
    code: status === 404 ? 'invalid_response' : 'auth_required',
  });
  expect(scan.pages).toEqual([1]);
  expect(scan.requests).toEqual([]);
  expect(scan.routine().lastSuccessAt).toBeNull();
  await expect(scan.tick(3)).rejects.toMatchObject({ code: 'invalid_response' });
  expect(scan.requests).toEqual([3, 1]);
});

it.each([401, 403, 'abort'])('stops on %s during recovery without trying buffered details', async failure => {
  const scan = fixture((number, cancel) => {
    if (number === 3) {
      if (failure === 'abort') cancel.abort();
      else return new Response(null, { status: Number(failure) });
    }
    return new Response(null, { status: 404 });
  });
  await expect(scan.tick(1)).rejects.toMatchObject({ code: 'invalid_response' });
  scan.restart();
  await expect(scan.tick(2)).rejects.toMatchObject(
    failure === 'abort' ? { name: 'AbortError' } : { code: 'auth_required' },
  );
  expect(scan.requests).toEqual([3]);
  expect(scan.items()).toEqual([]);
  expect(scan.routine().lastSuccessAt).toBeNull();
});

it('keeps the resume point through a 429 and does no work before the deadline', async () => {
  let limited = true;
  const scan = fixture(number => {
    if (number !== 3) return new Response(null, { status: 404 });
    if (!limited) return Response.json(row(number));
    return new Response(null, { status: 429, headers: { 'retry-after': '120' } });
  });
  await expect(scan.tick(1)).rejects.toMatchObject({ code: 'invalid_response' });
  await expect(scan.tick(2)).rejects.toMatchObject({ code: 'rate_limit' });
  expect(scan.requests).toEqual([3]);
  expect(scan.routine().nextRunAt).toBe(4 * intervalMs);
  limited = false;
  scan.restart();
  await scan.tick(3);
  expect(scan.pages).toEqual([]);
  expect(scan.requests).toEqual([]);
  await expect(scan.tick(4)).rejects.toMatchObject({ code: 'invalid_response' });
  expect(scan.requests).toEqual([3, 1, 2]);
  expect(scan.routine().lastSuccessAt).toBeNull();
});

it('bounds a repository-wide run of detail 404s to two requests', async () => {
  const scan = fixture(() => new Response(null, { status: 404 }));
  await expect(scan.tick(1, 100)).rejects.toMatchObject({ code: 'invalid_response' });
  expect(scan.requests).toEqual([1, 2]);
  expect(scan.items()).toEqual([]);
  expect(scan.routine().lastSuccessAt).toBeNull();
  scan.restart();
  await expect(scan.tick(2, 100)).rejects.toMatchObject({ code: 'invalid_response' });
  expect(scan.pages).toEqual([1]);
  expect(scan.requests).toEqual([3, 4]);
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
