import { createServer } from 'node:http';
import { once } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { callCore, follow, readEvents } from '../src/runtime.js';
import type { Notice } from '../src/bridge.js';

afterEach(() => vi.unstubAllGlobals());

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
