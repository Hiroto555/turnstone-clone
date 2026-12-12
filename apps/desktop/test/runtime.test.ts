import { createServer } from 'node:http';
import { once } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { callCore, follow, readEvents } from '../src/runtime.js';
import type { Notice } from '../src/bridge.js';

afterEach(() => vi.unstubAllGlobals());
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

const endpoint = { port: 8888, token: 'only-main' };
const headers = { 'Content-Type': 'text/event-stream; charset=utf-8' };

it('distinguishes literal Markdown from an unsafe redacted Brain base', async () => {
  const scope = { kind: 'shared' };
  const snapshot = (markdown: string) => ({ version: 1, scope, revision: 1, digest: 'a'.repeat(64),
    entries: [{ id: 'a', markdown }], tombstones: [] });
  const literal = snapshot('code=200 [非表示]\nExit code=0\nExit code: -1\nHTTP status code=200. Exit code=0.');
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(literal))
    .mockResolvedValueOnce(Response.json(snapshot('?code=private'))));
  await expect(callCore(endpoint, 'readBrain', [scope])).resolves.toEqual(literal);
  await expect(callCore(endpoint, 'readBrain', [scope])).rejects.toThrow('masked_brain');
});

it('checks Brain privacy before any write and distinguishes a concurrent masked result', async () => {
  const base = { version: 1, scope: { kind: 'shared' }, revision: 1, digest: 'b'.repeat(64),
    entries: [], tombstones: [] };
  const commit = (markdown: string) => callCore(endpoint, 'commitBrain', [{
    base, changes: [{ op: 'put', entry: { id: 'a', markdown } }],
  }, 'id']);
  const result = (markdown: string) => ({ conflicts: [], snapshot: { ...base, revision: 2,
    entries: [{ id: 'a', markdown }] } });
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(result('Exit code=0')))
    .mockResolvedValueOnce(Response.json(result('password=private')));
  vi.stubGlobal('fetch', fetch);
  await expect(commit('?code=0')).rejects.toThrow('masked_brain');
  await expect(commit('?code=0.')).rejects.toThrow('masked_brain');
  await expect(commit('code=200.private')).rejects.toThrow('masked_brain');
  await expect(commit('Bearer private')).rejects.toThrow('masked_brain');
  expect(fetch).not.toHaveBeenCalled();
  await expect(commit('Exit code=0')).resolves.toEqual(result('Exit code=0'));
  await expect(commit('clean')).rejects.toThrow('masked_result');
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each(['HTTP status code=200.', 'Exit code=0. Next step', 'Exit code: -1。'])(
  'allows punctuated numeric codes on save: %s', async markdown => {
    const base = { version: 1, scope: { kind: 'shared' }, revision: 1, digest: 'c'.repeat(64),
      entries: [], tombstones: [] };
    const entry = { id: 'a', markdown };
    const result = { conflicts: [], snapshot: { ...base, revision: 2, entries: [entry] } };
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json(result)));
    await expect(callCore(endpoint, 'commitBrain', [{ base, changes: [{ op: 'put', entry }] }, 'id']))
      .resolves.toEqual(result);
  },
);

it('keeps repository DTOs valid after masking without losing short names or routine IDs', async () => {
  const routine = { id: 'watch', threadId: 't', childBotId: 'b', repository: 'acme/sk-tools',
    nextRunAt: 1, lastSuccessAt: null, intervalMs: 60000, enabled: true };
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json([
    routine, { ...routine, id: 'other', repository: 'acme/sk-' + 'private'.repeat(4) },
  ])));
  expect(await callCore(endpoint, 'listRoutines', [{}])).toEqual([
    routine, { ...routine, id: 'other', repository: 'acme/redacted' },
  ]);
});
const frame = (id: number, text: string) => 'id: ' + id + '\r\nevent: run.delta\r\ndata: ' +
  JSON.stringify({ type: 'run.delta', threadId: 't', runId: 'r', attempt: 1, id, text, createdAt: 0 }) + '\r\n\r\n';

it('coalesces wakes during backoff and live reads, cancelling the old retry and replaying complete IDs', async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  const controller = new AbortController();
  const resumes = new EventTarget();
  const wake = () => {
    for (let i = 0; i < 10; i++) resumes.dispatchEvent(new Event('resume'));
  };
  const requests: string[] = [];
  let active = 0;
  let peak = 0;
  const encode = (value: string) => new TextEncoder().encode(value);
  const partial = encode(frame(5, '日本語'));
  vi.stubGlobal('fetch', vi.fn(async (_, init) => {
    requests.push(init.headers['Last-Event-ID']);
    if (requests.length === 1) {
      return new Response(partial.slice(0, partial.indexOf(0xe6) + 1), { headers });
    }
    const body = new ReadableStream({
      start(stream) {
        peak = Math.max(peak, ++active);
        init.signal.addEventListener('abort', () => { active--; stream.error(new Error()); });
        stream.enqueue(encode(frame(5, '日本語') + (requests.length > 2 ? frame(8, 'end') : '')));
      },
    });
    return new Response(body, { headers });
  }));
  const ids: number[] = [];
  const following = follow(() => endpoint, 't', 2, controller.signal, notice => {
    if ('event' in notice) ids.push(notice.event.id);
  }, resumes);
  await vi.advanceTimersByTimeAsync(224);
  expect(requests).toEqual(['2']);
  wake();
  await vi.advanceTimersByTimeAsync(226);
  expect(requests).toEqual(['2', '2']);
  expect(ids).toEqual([5]);
  wake();
  await vi.advanceTimersByTimeAsync(20_000);
  expect(requests).toEqual(['2', '2', '5']);
  expect(ids).toEqual([5, 8]);
  expect(peak).toBe(1);
  controller.abort();
  await following;
  wake();
  expect(active).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it('jitters even capped retries through a long outage and cancels the last timer on unsubscribe', async () => {
  vi.useFakeTimers();
  const random = vi.spyOn(Math, 'random').mockReturnValue(0);
  const fetch = vi.fn().mockRejectedValue(new Error());
  vi.stubGlobal('fetch', fetch);
  const controller = new AbortController();
  const following = follow(() => endpoint, 't', 8, controller.signal, vi.fn());
  for (const [index, wait] of [150, 300, 600, 1200, 2400, 4800, 5000, 10_000, 5000].entries()) {
    await vi.advanceTimersByTimeAsync(wait - 1);
    expect(fetch).toHaveBeenCalledTimes(index + 1);
    if (index === 6) random.mockReturnValueOnce(0.99999);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetch).toHaveBeenCalledTimes(index + 2);
  }
  controller.abort();
  await following;
  expect(vi.getTimerCount()).toBe(0);
});

it('preserves split credential context through replay and bearer rotation on Core restart', async () => {
  const marker = 'SyntheticOnly_8F93B55C';
  const fetch = vi.fn().mockResolvedValueOnce(new Response(frame(1, 'Bea'), { headers }))
    .mockResolvedValueOnce(new Response(frame(1, 'Bea') + frame(2, 'rer ' + marker), { headers }));
  vi.stubGlobal('fetch', fetch);
  const controller = new AbortController();
  const notices: Notice[] = [];
  await follow(() => ({ ...endpoint, token: fetch.mock.calls.length ? 'new-server' : 'previous-server' }),
    't', 0, controller.signal, notice => {
      notices.push(notice);
      if ('event' in notice && notice.event.id === 2) controller.abort();
    });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(notices.filter(n => 'event' in n)).toHaveLength(2);
  expect(JSON.stringify(notices)).not.toContain(marker);
});

it('uses only authenticated loopback requests, forbids redirects and validates both directions', async () => {
  const input = { name: 'A', instructions: 'one', provider: 'mock', model: 'mock' };
  const output = { ...input, id: 'b', createdAt: 1, instructions: 'only-main' };
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(output))
    .mockResolvedValueOnce(Response.json({ ...output, key: 'secret' }));
  vi.stubGlobal('fetch', fetch);
  const bot = await callCore(endpoint, 'createBot', [input, 'uuid']);
  expect(bot.instructions).not.toContain('only-main');
  expect(fetch).toHaveBeenCalledWith('http://127.0.0.1:8888/v1/bots', expect.objectContaining({
    method: 'POST', redirect: 'error', body: JSON.stringify(input),
    headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'uuid', Authorization: 'Bearer only-main' },
  }));
  await expect(callCore(endpoint, 'createBot', [input, 'uuid'])).rejects.toThrow();
});

it('decodes fragmented UTF-8 and CRLF, ignores keepalives and rejects incorrect thread or ID', async () => {
  const bytes = new TextEncoder().encode(': keepalive\r\n\r\n' + frame(6, '日本語') + 'id: 9\n');
  const body = new ReadableStream({ start(controller) {
    for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
    controller.close();
  } });
  const events = [];
  for await (const event of readEvents(new Response(body, { headers }), 't')) events.push(event);
  expect(events).toMatchObject([{ id: 6, text: '日本語' }]);
  for (const data of [frame(6, '').replace('id: 6', 'id: 7'), frame(6, '').replace('"t"', '"wrong"')]) {
    await expect(readEvents(new Response(data, { headers }), 't').next()).rejects.toThrow();
  }
});

it('reconnects after a real partial frame with the last complete ID, allowing gaps but not duplicates', async () => {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(String(request.headers['last-event-id']));
    response.writeHead(200, headers);
    if (requests.length === 1) response.end(frame(42, 'a') + frame(49, 'b').slice(0, -1));
    else response.end(frame(42, 'a') + frame(49, 'b'));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error();
  const controller = new AbortController();
  const notices: Notice[] = [];
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    await follow(() => ({ ...endpoint, port: address.port }), 't', 39, controller.signal, notice => {
      notices.push(notice);
      if ('event' in notice && notice.event.id === 49) controller.abort();
    });
    expect(requests).toEqual(['39', '42']);
    expect(notices.map(item => 'event' in item ? item.event.id : item.connection))
      .toEqual(['live', 42, 'reconnecting', 'live', 49]);
  } finally {
    clearTimeout(timer);
    server.close();
    server.closeAllConnections();
  }
});
