import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { bodyChunks, lines, MAX_FRAME_BYTES, parseJson, type HttpClient } from './http.js';
import { reap } from './process-group.js';
import { abortable, invalid, object, ProviderError } from './stream.js';

export type McpTransport = {
  kind: 'stdio';
  /** Absolute, reviewed, no-argument OS sandbox wrapper, not a model-supplied command. */
  launcher: string;
  /** Host must attest filesystem/network confinement and process group ownership. */
  verifyIsolation: (launcher: string) => boolean;
} | {
  kind: 'http';
  endpoint: string;
  /** Only for endpoints with documented Idempotency-Key support. */
  idempotencyKey?: boolean;
  token?: () => Promise<string | null>;
  /** Trusted, single-send client only. Never inject a retrying SDK. */
  fetch?: HttpClient;
};

const protocolVersion = '2025-06-18';
const blocked = new Set<string>();
type Json = Record<string, unknown>;
type Exchange = (method: string, params: Json, id?: string, operationId?: string) => Promise<Json>;
type ToolCall = (params: Json, operationId?: string) => Promise<Json>;
type Use<T> = (call: ToolCall, credentials: readonly string[]) => Promise<T>;

function frame(method: string, params: Json, id?: string) {
  return JSON.stringify({ jsonrpc: '2.0', id, method, params });
}

function result(text: string, id: string) {
  const message = object(parseJson(text));
  if (message.jsonrpc !== '2.0' || 'error' in message || message.method === 'notifications/tools/list_changed') invalid();
  if (!('id' in message) && typeof message.method === 'string' &&
      message.method.startsWith('notifications/') && !('result' in message)) return;
  if ('method' in message || message.id !== id) invalid();
  return object(message.result);
}

async function initialize(exchange: Exchange) {
  const init = await exchange('initialize', {
    protocolVersion, capabilities: {}, clientInfo: { name: 'turnstone', version: '1.0.0' },
  }, randomUUID());
  if (init.protocolVersion !== protocolVersion) invalid();
  object(object(init.capabilities).tools);
  await exchange('notifications/initialized', {});
  return (params: Json, operationId?: string) => exchange('tools/call', params, randomUUID(), operationId);
}

function budget() {
  let remaining = MAX_FRAME_BYTES;
  return async function* bounded(chunks: AsyncIterable<Uint8Array>) {
    for await (const chunk of chunks) {
      remaining -= chunk.byteLength;
      if (remaining < 0) invalid();
      yield chunk;
    }
  };
}

async function stdio<T>(config: Extract<McpTransport, { kind: 'stdio' }>, signal: AbortSignal, use: Use<T>) {
  const { launcher } = config;
  if (process.platform === 'win32' || !isAbsolute(launcher)) invalid();
  const cwd = await mkdtemp(join(tmpdir(), 'turnstone-mcp-'));
  try {
    if (blocked.has(launcher) || config.verifyIsolation(launcher) !== true) invalid();
    signal.throwIfAborted();
    const child = spawn(launcher, [], { cwd, env: {}, detached: true, shell: false });
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    const fault = new AbortController();
    const fail = () => fault.abort();
    const alive = AbortSignal.any([signal, fault.signal]);
    child.on('error', fail);
    child.on('exit', fail);
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    child.stderr.on('error', fail);
    let stderr = 0;
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.byteLength;
      if (stderr > 64 * 1024) fail();
    });
    const stdout = lines(budget()(child.stdout));
    const exchange: Exchange = async (method, params, id) => {
      alive.throwIfAborted();
      await abortable(new Promise<void>((resolve, reject) => {
        child.stdin.write(frame(method, params, id) + '\n', error => error ? reject(error) : resolve());
      }), alive);
      if (!id) return {};
      for (let n = 0; n < 128; n++) {
        const line = await abortable(stdout.next(), alive);
        if (line.done) invalid();
        const reply = result(line.value, id);
        if (reply) return reply;
      }
      return invalid();
    };
    try {
      const call = await initialize(exchange);
      alive.throwIfAborted();
      return await use(call, []);
    } finally {
      child.stdin.end();
      child.stdout.destroy();
      child.stderr.destroy();
      await reap(child, closed).catch(() => {
        blocked.add(launcher);
        throw new ProviderError('unavailable');
      });
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

async function sse(chunks: AsyncIterable<Uint8Array>, id: string) {
  let data: string[] = [];
  for await (const line of lines(chunks)) {
    if (line.startsWith('data:')) data.push(line.slice(5));
    if (!line && data.length) {
      const reply = result(data.join('\n'), id);
      if (reply) return reply;
      data = [];
    }
  }
  return invalid();
}

async function http<T>(config: Extract<McpTransport, { kind: 'http' }>, signal: AbortSignal, use: Use<T>) {
  const endpoint = new URL(config.endpoint);
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || endpoint.search ||
      endpoint.hash || endpoint.href !== config.endpoint) invalid();
  const token = config.token ? await abortable(config.token(), signal) : undefined;
  if (config.token && !token) throw new ProviderError('auth_required');
  const headers: Record<string, string> = {
    Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json',
  };
  if (token) headers.Authorization = 'Bearer ' + token;
  const bounded = budget();
  const exchange: Exchange = async (method, params, id, operationId) => {
    signal.throwIfAborted();
    const timeout = new AbortController();
    const active = AbortSignal.any([signal, timeout.signal]);
    let timer = setTimeout(() => timeout.abort(), 10_000);
    try {
      // A stream body cannot be transparently replayed (e.g. on HTTP 421).
      const body = new Blob([frame(method, params, id)]).stream();
      const requestHeaders = { ...headers };
      if (operationId && config.idempotencyKey === true) requestHeaders['Idempotency-Key'] = operationId;
      const init = { method: 'POST', body, duplex: 'half', headers: requestHeaders,
        redirect: 'error', credentials: 'omit', signal: active } as const;
      const response = await abortable((config.fetch ?? fetch)(endpoint.href, init), active);
      clearTimeout(timer);
      timer = setTimeout(() => timeout.abort(), 15_000);
      if (response.redirected || response.status !== (id ? 200 : 202)) invalid();
      const session = response.headers.get('mcp-session-id');
      if (method === 'initialize') {
        if (session !== null) {
          if (!/^[!-~]{1,256}$/.test(session)) invalid();
          headers['Mcp-Session-Id'] = session;
        }
        headers['MCP-Protocol-Version'] = protocolVersion;
      } else if (session !== null && session !== headers['Mcp-Session-Id']) invalid();
      if (!id) return {};
      const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
      async function* chunks() {
        for await (const chunk of bounded(bodyChunks(response, active))) {
          timer.refresh();
          yield chunk;
        }
      }
      if (type === 'text/event-stream') return await sse(chunks(), id);
      if (type !== 'application/json') invalid();
      const bytes: Uint8Array[] = [];
      for await (const chunk of chunks()) bytes.push(chunk);
      return result(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(bytes)), id) ?? invalid();
    } finally {
      clearTimeout(timer);
      timeout.abort();
    }
  };
  try {
    const call = await initialize(exchange);
    return await use(call, [token ?? '', headers['Mcp-Session-Id'] ?? '']);
  } finally {
    if (headers['Mcp-Session-Id']) {
      // Session termination is independent of Stop and cannot change the tool outcome.
      const cleanup = AbortSignal.timeout(1_000);
      try {
        const response = await abortable((config.fetch ?? fetch)(endpoint.href, {
          method: 'DELETE', headers, signal: cleanup, redirect: 'error', credentials: 'omit',
        }), cleanup);
        void response.body?.cancel().catch(() => {});
      } catch {
        // Servers may not support explicit termination. Never replay on cleanup failure.
      }
    }
  }
}

/** A fresh connection per invocation: no shared pending IDs, reconnection or write replay. */
export function withMcpSession<T>(config: McpTransport, signal: AbortSignal, use: Use<T>) {
  return config.kind === 'http' ? http(config, signal, use) : stdio(config, signal, use);
}
