import { once } from 'node:events';
import { createServer } from 'node:http';
import { expect, it, vi } from 'vitest';
import { GitHubPullRequestReader } from '../src/index.js';

const repository = 'org/repo';
const signal = new AbortController().signal;
const row = {
  number: 1, state: 'open', title: 'title', body: null, user: { login: 'author' },
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-02-01T00:00:00Z',
};

it('limits the read policy to GET for the configured repository and API host', () => {
  const reader = new GitHubPullRequestReader({ allowedRepositories: () => [repository] });
  const list = 'https://api.github.com/repos/org/repo/pulls';
  expect(reader.canRead(repository, 'GET', list)).toBe(true);
  expect(reader.canRead(repository, 'GET', list + '/1')).toBe(true);
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']) {
    expect(reader.canRead(repository, method, list)).toBe(false);
  }
  expect(reader.canRead('org/other')).toBe(false);
  expect(reader.canRead(repository, 'GET', list.replace('api.github.com', 'example.org'))).toBe(false);
});

it('uses only GET on fixed GitHub endpoints, even with untrusted pagination links', async () => {
  const received: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    received.push([req.method, url.pathname, url.searchParams.get('page'), req.headers.authorization].join(' '));
    if (url.searchParams.get('page') === '1') {
      res.setHeader('Link', '<https://elsewhere.invalid/not-allowed>; rel="next"');
      res.end(JSON.stringify([row]));
    } else if (url.searchParams.has('page')) {
      res.end(JSON.stringify([{ ...row, number: 2, user: null }]));
    } else res.end(JSON.stringify(row));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('missing local address');
    const reader = new GitHubPullRequestReader({
      token: async () => 'test',
      fetch: (input, init) => {
        const url = new URL(input);
        expect(url.origin).toBe('https://api.github.com');
        expect(init.redirect).toBe('error');
        if (url.search) expect(url.searchParams.get('state')).toBe('open');
        return fetch('http://127.0.0.1:' + address.port + url.pathname + url.search, init);
      },
    });
    const rows = [];
    for await (const pr of reader.listOpen(repository, signal)) rows.push(pr);
    const detail = await reader.get(repository, 1, signal);
    expect(detail).toEqual({
      repository, number: 1, title: 'title', body: '', author: 'author',
      createdAt: Date.parse(row.created_at), updatedAt: Date.parse(row.updated_at),
    });
    expect(rows).toEqual([detail, { ...detail, number: 2, author: '[deleted]' }]);
    expect(received).toEqual([
      'GET /repos/org/repo/pulls 1 Bearer test',
      'GET /repos/org/repo/pulls 2 Bearer test',
      'GET /repos/org/repo/pulls/1  Bearer test',
    ]);
  } finally {
    server.close();
    await once(server, 'close');
  }
});

it.each([
  [429, { 'retry-after': '5' }, 5000],
  [429, { 'retry-after': '9007199254000' }, 86_400_000],
  [403, { 'x-ratelimit-reset': '9007199254000', 'x-ratelimit-remaining': '0' }, 86_400_000],
  [429, { 'retry-after': 'Thu, 01 Jan 1970 00:01:00 GMT' }, 59000],
  [403, { 'x-ratelimit-reset': '61', 'x-ratelimit-remaining': '0' }, 60000],
  [429, {}, 60000],
] as const)('honors %i rate limit without repeated HTTP', async (status, headers, wait) => {
  let now = 1000;
  const fetch = vi.fn().mockResolvedValueOnce(new Response('private', { status, headers }))
    .mockResolvedValueOnce(Response.json(row));
  const reader = new GitHubPullRequestReader({ fetch, now: () => now });
  await expect(reader.get(repository, 1, signal)).rejects.toMatchObject({ code: 'rate_limit', retryAfterMs: wait });
  now += wait - 1;
  await expect(reader.listOpen(repository, signal).next()).rejects.toMatchObject({ code: 'rate_limit', retryAfterMs: 1 });
  expect(fetch).toHaveBeenCalledTimes(1);
  now++;
  expect((await reader.get(repository, 1, signal)).number).toBe(1);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('rejects path traversal and redirects; never falls back to anonymous when a token is required', async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 302, headers: { Location: 'https://example.invalid' } }));
  const reader = new GitHubPullRequestReader({ fetch });
  for (const path of ['org/..', 'org/repo?write', 'org/repo/pulls', 'https://elsewhere.invalid']) {
    await expect(reader.get(path, 1, signal)).rejects.toMatchObject({ code: 'invalid_response' });
  }
  await expect(reader.get(repository, 1.5, signal)).rejects.toMatchObject({ code: 'invalid_response' });
  await expect(reader.get(repository, 1, AbortSignal.abort())).rejects.toMatchObject({ code: 'cancelled' });
  const required = new GitHubPullRequestReader({ fetch, token: async () => null });
  await expect(required.get(repository, 1, signal)).rejects.toMatchObject({ code: 'auth_required' });
  expect(fetch).not.toHaveBeenCalled();
  await expect(reader.get(repository, 1, signal)).rejects.toMatchObject({ code: 'invalid_response' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('bounds transient retries and never treats bad data as an empty page', async () => {
  const fetch = vi.fn(async () => new Response('private', { status: 503 }));
  const reader = new GitHubPullRequestReader({ fetch });
  await expect(reader.get(repository, 1, signal)).rejects.toMatchObject({ code: 'unavailable' });
  expect(fetch).toHaveBeenCalledTimes(3);
  fetch.mockResolvedValueOnce(Response.json({ message: 'bad' }));
  await expect(reader.listOpen(repository, signal).next()).rejects.toMatchObject({ code: 'invalid_response' });
  fetch.mockResolvedValueOnce(Response.json(row));
  await expect(reader.get(repository, 2, signal)).rejects.toMatchObject({ code: 'invalid_response' });
});
