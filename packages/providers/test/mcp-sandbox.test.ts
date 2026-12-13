import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  McpSandbox, OperationLedger, operationId, type McpApproval, type McpOptions, type McpTransport,
} from '../src/index.js';
import { reap } from '../src/process-group.js';

const signal = new AbortController().signal;
const secret = 'vault-canary';
const credential = 'header-only-canary';
const request = {
  operationId: operationId('message', 'calendar'), runId: 'run', attempt: 1,
  tool: 'schedule', arguments: { day: 1, title: '東京' },
};
const read = { tool: 'lookup', arguments: { id: 'event' } };
const receipt = { externalRef: 'event-7' };
const initialized = { protocolVersion: '2025-06-18', capabilities: { tools: {} } };
let dir: string;
let ledger: OperationLedger;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'turnstone-tools-'));
  ledger = new OperationLedger(join(dir, 'operations.sqlite'));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  ledger.close();
  rmSync(dir, { force: true, recursive: true });
});

function sandbox(transport: McpTransport, overrides: Partial<McpOptions> = {}) {
  return new McpSandbox({
    target: 'calendar', account: 'user', version: 'v1', ledger, transport,
    tools: [
      { name: 'schedule', kind: 'external-write', input: { title: 'text', day: 'integer' } },
      { name: 'lookup', kind: 'read-only', input: { id: 'id' }, output: { title: 'text' } },
    ],
    knownSecrets: () => [secret], isCurrent: () => true, approve: async () => true, ...overrides,
  });
}

function json(id: string, result: unknown) {
  return Response.json({ jsonrpc: '2.0', id, result }, { headers: { 'Mcp-Session-Id': 'session-1' } });
}

function http(reply: (id: string) => Response | Promise<Response> = id => json(id, {
  content: [{ type: 'text', text: secret }], structuredContent: receipt,
})) {
  const bodies: string[] = [];
  const calls = vi.fn(reply);
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    if (init.method === 'DELETE') return new Response(null, { status: 204 });
    const body = await new Response(init.body).text();
    bodies.push(body);
    const { id, method } = JSON.parse(body);
    if (method === 'initialize') return json(id, initialized);
    if (method === 'notifications/initialized') return new Response(null, { status: 202 });
    if (method !== 'tools/call') throw Error('unexpected_method');
    return calls(id);
  });
  const transport = { kind: 'http', endpoint: 'https://example.org/mcp', token: async () => credential, fetch } as const;
  return { transport, bodies, calls, fetch };
}

it('rejects unknown tools, unauthorized writes, wrong classifications and invalid public DTOs before I/O', async () => {
  const { transport, fetch } = http();
  const deny = sandbox(transport, { approve: async () => false });
  await expect(deny.write(request, {} as McpApproval, signal)).rejects.toThrow('auth_required');
  await expect(deny.requestApproval(request, signal)).rejects.toThrow('auth_required');
  const host = sandbox(transport);
  await expect(host.read(request, signal)).rejects.toThrow();
  await expect(host.read({ ...read, tool: 'unknown' }, signal)).rejects.toThrow();
  await expect(host.requestApproval({ ...request, ...read }, signal)).rejects.toThrow();
  for (const args of [
    { ...request.arguments, token: 'private' }, { day: '1', title: 'x' }, { day: 1, title: secret },
    { day: 1, title: 'Bearer sensitive' }, { day: 1, title: '東'.repeat(2048) },
  ]) await expect(host.requestApproval({ ...request, arguments: args }, signal)).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
  expect(ledger.get(request.operationId)).toBeUndefined();
});

it('binds one-use approval to this connection, live attempt, immutable arguments and deadline', async () => {
  const { transport, fetch } = http();
  const host = sandbox(transport);
  const other = sandbox(transport);
  for (const change of [
    { attempt: 2 }, { operationId: 'other' }, { runId: 'other' }, { arguments: { day: 2, title: '東京' } },
  ]) {
    const permit = await host.requestApproval(request, signal);
    await expect(host.write({ ...request, ...change }, permit, signal)).rejects.toThrow('auth_required');
    await expect(host.write(request, permit, signal)).rejects.toThrow('auth_required');
  }
  const cancel = new AbortController();
  const revoked = await host.requestApproval(request, cancel.signal);
  cancel.abort();
  await expect(host.write(request, revoked, signal)).rejects.toThrow();
  const grant = await host.requestApproval(request, signal);
  expect(JSON.stringify(grant)).toBe('{}');
  await expect(other.write(request, grant, signal)).rejects.toThrow('auth_required');
  vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 31_000);
  await expect(host.write(request, grant, signal)).rejects.toThrow('auth_required');
  expect(fetch).not.toHaveBeenCalled();
});

it('sends a single tools/call across concurrent approvals, pins the account and returns only the receipt', async () => {
  const { transport, bodies, calls, fetch } = http();
  const host = sandbox({ ...transport, idempotencyKey: true });
  const permits = await Promise.all([1, 2].map(() => host.requestApproval(request, signal)));
  const results = await Promise.all(permits.map(token => host.write({
    ...request, arguments: { title: '東京', day: 1 },
  }, token, signal)));
  expect(results.some(result => result.state === 'confirmed')).toBe(true);
  expect(calls).toHaveBeenCalledTimes(1);
  expect(bodies.concat(JSON.stringify(results)).join('')).not.toContain(secret);
  expect(bodies.join('')).not.toContain(credential);
  const index = bodies.findIndex(body => body.includes('tools/call'));
  expect(JSON.parse(bodies[index]!)).toMatchObject({
    jsonrpc: '2.0', params: { name: 'schedule', arguments: request.arguments },
  });
  expect(fetch.mock.calls[index]).toMatchObject(['https://example.org/mcp', {
    method: 'POST', redirect: 'error', headers: {
      Authorization: 'Bearer ' + credential, 'Mcp-Session-Id': 'session-1', 'Idempotency-Key': request.operationId,
    },
  }]);
  expect(fetch.mock.calls.filter(([, init]) => new Headers(init.headers).has('Idempotency-Key'))).toHaveLength(1);
  const next = { ...request, attempt: 2 };
  const restored = await host.write(next, await host.requestApproval(next, signal), signal);
  expect(restored).toMatchObject({ state: 'confirmed', ...receipt, attempt: 1 });
  expect(calls).toHaveBeenCalledTimes(1);
  await expect(host.write(request, permits[0]!, signal)).rejects.toThrow('auth_required');
});

it.each(['success', 'stop', 'cleanupFailure', 'stateless'])('closes only negotiated HTTP sessions: %s', async mode => {
  const controller = new AbortController();
  const { transport, calls } = http(id => {
    if (mode === 'stop') controller.abort();
    return json(id, { content: [], structuredContent: receipt });
  });
  const remove = vi.fn(async (url: string, init: RequestInit) => {
    if (mode === 'cleanupFailure') throw Error(secret);
    return transport.fetch(url, init);
  });
  const host = sandbox({ ...transport, fetch: async (url, init) => {
    if (init.method === 'DELETE') return remove(url, init);
    const reply = await transport.fetch(url, init);
    if (mode === 'stateless') reply.headers.delete('Mcp-Session-Id');
    return reply;
  } });
  const result = await host.write(request, await host.requestApproval(request, signal), controller.signal);
  expect(result.state).toBe(mode === 'stop' ? 'uncertain' : 'confirmed');
  expect(calls).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledTimes(mode === 'stateless' ? 0 : 1);
  if (mode !== 'stateless') {
    const [url, init] = remove.mock.calls[0]!;
    expect(url).toBe(transport.endpoint);
    expect(init).toMatchObject({ redirect: 'error', headers: { 'Mcp-Session-Id': 'session-1',
      'MCP-Protocol-Version': initialized.protocolVersion, Authorization: 'Bearer ' + credential } });
    expect(init.body).toBeUndefined();
    expect(init.signal).not.toBe(controller.signal);
  }
});

it('keeps unresolved effects fenced across permission revisions and new operation IDs', async () => {
  const { transport, calls } = http(() => new Response(null, { status: 202 }));
  const original = sandbox(transport);
  const grant = await original.requestApproval(request, signal);
  expect((await original.write(request, grant, signal)).state).toBe('uncertain');
  const updated = sandbox(transport, { version: 'v2' });
  const retry = { ...request, operationId: operationId('replacement', 'calendar') };
  await expect(updated.write(retry, await updated.requestApproval(retry, signal), signal)).rejects.toThrow();
  expect(ledger.get(retry.operationId)).toBeUndefined();
  expect(calls).toHaveBeenCalledTimes(1);
});

it('rechecks the attempt after async setup and refuses unpinned HTTP endpoints', async () => {
  const { transport, calls, fetch } = http();
  for (const endpoint of ['http://example.org/mcp', 'https://a:b@example.org/', 'https://example.org/?key=x']) {
    await expect(sandbox({ ...transport, endpoint }).read(read, signal)).rejects.toThrow();
  }
  expect(fetch).not.toHaveBeenCalled();
  let live = true;
  const host = sandbox({ ...transport, token: async () => { live = false; return credential; } },
    { isCurrent: () => live });
  await expect(host.write(request, await host.requestApproval(request, signal), signal)).rejects.toThrow();
  expect(calls).not.toHaveBeenCalled();
  expect(ledger.get(request.operationId)).toBeUndefined();
});

it('does not pass credentials in arguments, raw content, diagnostics or the persisted reference', async () => {
  const { transport, calls } = http(id => json(id, { content: [], structuredContent: { externalRef: credential } }));
  const host = sandbox(transport);
  await expect(host.read({ ...read, arguments: { id: credential } }, signal)).rejects.toThrow('unavailable');
  await expect(host.read({ ...read, arguments: { id: 'session-1' } }, signal)).rejects.toThrow('unavailable');
  expect(calls).not.toHaveBeenCalled();
  const result = await host.write(request, await host.requestApproval(request, signal), signal);
  expect(result).toMatchObject({ state: 'uncertain', externalRef: null });
  expect(JSON.stringify(result)).not.toContain(credential);
  const broken = http(() => { throw Error(secret); });
  await expect(sandbox(broken.transport).read(read, signal)).rejects.toThrow(/^unavailable$/);
});

it('accepts bounded SSE data and whitespace-prefixed JSON but never forwards raw content', async () => {
  const expected = { title: '東京' };
  const result = { content: [{ type: 'text', text: secret }], structuredContent: expected };
  for (const sse of [true, false]) {
    const { transport } = http(id => {
      const data = JSON.stringify({ jsonrpc: '2.0', id, result });
      return new Response(sse ? ': ping\n\ndata: ' + data + '\n\n' : ' \n ' + data,
        { headers: { 'Content-Type': sse ? 'text/event-stream' : 'application/json' } });
    });
    expect(await sandbox(transport).read(read, signal)).toEqual(expected);
  }
});

it.each(['accepted', 'truncated', 'redirect', 'wrongId', 'error', 'rpcError', 'invalidUtf8', 'oversized'])(
  'does not infer success or retry on ambiguous HTTP outcome: %s', async mode => {
    const { transport, calls } = http(id => {
      if (mode === 'accepted') return new Response(null, { status: 202 });
      if (mode === 'truncated') return new Response('data: {', { headers: { 'Content-Type': 'text/event-stream' } });
      if (mode === 'redirect') return Response.redirect('https://other.invalid/', 307);
      if (mode === 'rpcError') return Response.json({ jsonrpc: '2.0', id, error: { message: secret } });
      if (mode === 'invalidUtf8') return new Response(new Uint8Array([0xff]), { headers: { 'Content-Type': 'application/json' } });
      if (mode === 'oversized') return json(id, { content: ['東'.repeat(1_400_000)], structuredContent: receipt });
      return json(mode === 'wrongId' ? 'other' : id, { content: [], structuredContent: receipt, isError: mode === 'error' });
    });
    const host = sandbox(transport);
    for (const attempt of [1, 2]) {
      const next = { ...request, attempt };
      const result = await host.write(next, await host.requestApproval(next, signal), signal);
      expect(result.state).toBe('uncertain');
    }
    expect(calls).toHaveBeenCalledTimes(1);
  });

it.each(['stop', 'disconnect', 'timeout'])('leaves accepted writes uncertain after %s, not cancelled', async mode => {
  const controller = new AbortController();
  const { transport, calls } = http(() => {
    if (mode === 'stop') controller.abort(Error(secret));
    if (mode === 'disconnect') host.close();
    return new Promise<Response>(() => {});
  });
  const host = sandbox(transport, { timeoutMs: mode === 'timeout' ? 150 : 2_000 });
  const result = await host.write(request, await host.requestApproval(request, signal), controller.signal);
  expect(result).toMatchObject({ state: 'uncertain', externalRef: null });
  expect(calls).toHaveBeenCalledTimes(1);
  expect(ledger.get(request.operationId)).toEqual(result);
});

function stdio(mode: string): McpTransport {
  const launcher = join(dir, mode);
  writeFileSync(launcher, `#!${process.execPath}
const fs = require('node:fs');
const mode = ${JSON.stringify(mode)};
const send = (id, result) => process.stdout.write(JSON.stringify({jsonrpc: '2.0', id, result}) + '\\n');
require('node:readline').createInterface({input: process.stdin}).on('line', line => {
  const {id, method} = JSON.parse(line);
  if (method === 'initialize') return send(id, ${JSON.stringify(initialized)});
  if (method !== 'tools/call') return;
  fs.writeFileSync(__filename + '.capture', JSON.stringify({line, env: process.env, pid: process.pid, cwd: process.cwd()}));
  if (mode === 'crash') { process.stdout.write('{"jsonrpc":'); process.exit(2); }
  if (mode === 'flood') { process.stdin.destroy(); return process.stderr.write('private'.repeat(100000)); }
  if (mode === 'oversize') return process.stdout.write('東'.repeat(1400000));
  if (mode === 'reverse') return process.stdout.write(JSON.stringify({jsonrpc:'2.0', id, method:'sampling/createMessage'}) + '\\n');
  if (mode === 'wrapper') {
    require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {stdio:'inherit'});
    process.exit(1);
  }
  if (mode === 'hang') return setInterval(() => {}, 1000);
  send(id, {content: [], structuredContent: {title: '東京'}});
});`, { mode: 0o700 });
  return { kind: 'stdio', launcher, verifyIsolation: () => true };
}

it.skipIf(process.platform === 'win32')('requires verified confinement, inherits no host secrets and reaps a healthy server', async () => {
  vi.stubEnv('TURNSTONE_SECRET', secret);
  const transport = stdio('read');
  if (transport.kind !== 'stdio') throw Error();
  await expect(sandbox({ ...transport, verifyIsolation: () => false }).read(read, signal)).rejects.toThrow();
  expect(await sandbox(transport).read(read, signal)).toEqual({ title: '東京' });
  const capture = readFileSync(transport.launcher + '.capture', 'utf8');
  expect(capture).not.toContain(secret);
  const { pid, env, cwd } = JSON.parse(capture);
  expect(env.HOME).toBeUndefined();
  expect(cwd).not.toBe(process.cwd());
  expect(() => process.kill(-pid, 0)).toThrow();
});

it.skipIf(process.platform === 'win32')('drains an in-flight stdio write before close resolves', async () => {
  const host = sandbox(stdio('hang'));
  const grant = await host.requestApproval(request, signal);
  const pending = host.write(request, grant, signal);
  const capture = () => JSON.parse(readFileSync(join(dir, 'hang.capture'), 'utf8'));
  const { pid } = await vi.waitFor(capture, { timeout: 3000 });
  await host.close();
  expect(() => process.kill(-pid, 0)).toThrow();
  expect(ledger.get(request.operationId)?.state).toBe('uncertain');
  expect((await pending).state).toBe('uncertain');
});

it.skipIf(process.platform === 'win32')('waits through transient EPERM after a wrapper has already closed', async () => {
  const child = { pid: 42 } as ChildProcessWithoutNullStreams;
  const kill = vi.spyOn(process, 'kill')
    .mockReturnValueOnce(true)
    .mockImplementationOnce(() => { throw Object.assign(new Error(), { code: 'EPERM' }); })
    .mockImplementation(() => { throw Object.assign(new Error(), { code: 'ESRCH' }); });
  await reap(child, Promise.resolve());
  expect(kill.mock.calls).toEqual([[-42, 'SIGTERM'], [-42, 0], [-42, 0]]);
});

it.skipIf(process.platform === 'win32')('keeps a group with inconclusive probes fenced at the deadline', async () => {
  const child = { pid: 42 } as ChildProcessWithoutNullStreams;
  const kill = vi.spyOn(process, 'kill')
    .mockReturnValueOnce(true)
    .mockImplementation(() => { throw Object.assign(new Error(), { code: 'EPERM' }); });
  await expect(reap(child, Promise.resolve())).rejects.toThrow('timeout');
  expect(kill.mock.calls.slice(1).every(([pid, signal]) => pid === -42 && signal === 0)).toBe(true);
});

it.skipIf(process.platform === 'win32').each(['crash', 'flood', 'oversize', 'reverse', 'wrapper'])(
  'isolates stdio %s and reaps the whole group without disrupting another server', async mode => {
    const host = sandbox(stdio(mode));
    const grant = await host.requestApproval(request, signal);
    const [result, independent] = await Promise.all([
      host.write(request, grant, signal), sandbox(stdio('healthy')).read(read, signal),
    ]);
    expect(result.state).toBe('uncertain');
    expect(independent).toEqual({ title: '東京' });
    const { pid } = JSON.parse(readFileSync(join(dir, mode + '.capture'), 'utf8'));
    expect(() => process.kill(-pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  });
