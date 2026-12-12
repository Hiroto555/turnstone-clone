import { createHash, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import {
  IdempotencyKeySchema, http, idempotencyHeader, sse, type ApiError, type Operation,
} from '@turnstone/shared';
import { retryBusy, RuntimeError } from './database.js';
import { subscribe } from './events.js';
import type { McpRegistration } from '@turnstone/shared/operation-ledger';
import type { DurableBrain } from './services.js';
import { RuntimeStore } from './store.js';
import { waitForCleanup, Worker, type WorkerOptions } from './worker.js';

export interface RuntimeOptions extends WorkerOptions {
  dataDir: string;
  token: string;
  leaseMs?: number;
  mcp?: McpRegistration;
  openStore?: (path: string, leaseMs?: number) => RuntimeStore;
  onCommit?: Parameters<RuntimeStore['onCommit']>[0];
}

const status: Record<ApiError['code'], number> = {
  invalid_request: 400, unauthorized: 401, not_found: 404, conflict: 409, rate_limit: 429, internal: 500,
};

function authorizationDigest(header: string) {
  return createHash('sha256').update(header).digest();
}

function authenticate(req: IncomingMessage, expected: Buffer) {
  if (req.socket.remoteAddress !== '127.0.0.1' || req.headers.host !== '127.0.0.1:' + req.socket.localPort ||
    req.headers.origin !== undefined || req.headersDistinct.host?.length !== 1 ||
    req.headersDistinct.authorization?.length !== 1 ||
    !timingSafeEqual(authorizationDigest(req.headers.authorization ?? ''), expected)) {
    throw new RuntimeError('unauthorized');
  }
}

function parse<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, value: unknown) {
  const result = schema.safeParse(value);
  if (!result.success) throw new RuntimeError('invalid_request');
  return result.data;
}

async function body(req: IncomingMessage): Promise<unknown> {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '') ||
    req.headersDistinct['content-type']?.length !== 1) throw new RuntimeError('invalid_request');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 1_048_576) throw new RuntimeError('invalid_request');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new RuntimeError('invalid_request');
  }
}

function dispatch(store: RuntimeStore, brain: DurableBrain | undefined, op: Operation, raw: unknown, key: string) {
  switch (op) {
    case 'health':
      parse(http[op].input, raw);
      return { ok: true };
    case 'listBots':
    case 'listThreads':
    case 'listRoutines':
      parse(http[op].input, raw);
      return store[op]();
    case 'createBot': return store.createBot(key, parse(http[op].input, raw));
    case 'createThread': return store.createThread(key, parse(http[op].input, raw));
    case 'getThread': return store.getThread(parse(http[op].input, raw).threadId);
    case 'startRun': return store.startRun(key, parse(http[op].input, raw));
    case 'getRun': return store.getRun(parse(http[op].input, raw).runId);
    case 'cancelRun': return store.cancelRun(key, parse(http[op].input, raw));
    case 'createRoutine': return store.createRoutine(key, parse(http[op].input, raw));
    case 'setRoutineEnabled': return store.setRoutineEnabled(key, parse(http[op].input, raw));
    case 'readBrain':
      if (!brain) throw new RuntimeError('not_found');
      return store.readBrain(brain, parse(http[op].input, raw));
    case 'commitBrain':
      if (!brain) throw new RuntimeError('not_found');
      return store.commitBrain(brain, key, parse(http[op].input, raw));
  }
}

function json(response: ServerResponse, code: number, value: unknown) {
  response.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

async function route(req: IncomingMessage, response: ServerResponse, expected: Buffer,
  store: RuntimeStore, options: RuntimeOptions, worker: Worker) {
  authenticate(req, expected);
  if (!req.url?.startsWith('/v1/')) throw new RuntimeError('not_found');
  const url = new URL(req.url, 'http://127.0.0.1');
  const query = Object.fromEntries(url.searchParams);
  if (url.hash || Object.keys(query).length !== url.searchParams.size ||
    (req.method === 'POST' && url.search)) throw new RuntimeError('invalid_request');
  if (req.method === sse.method && url.pathname === sse.path) {
    const { threadId } = parse(sse.query, query);
    const cursor = parse(sse.cursor, req.headers[sse.cursorHeader.toLowerCase()] ?? '0');
    return subscribe(store, response, threadId, cursor);
  }
  const op = (Object.keys(http) as Operation[]).find(k =>
    http[k].method === req.method && http[k].path === url.pathname);
  if (!op) throw new RuntimeError('not_found');
  const post = req.method === 'POST';
  const key = post ? parse(IdempotencyKeySchema, req.headers[idempotencyHeader.toLowerCase()]) : '';
  const raw = post ? await body(req) : query;
  const execute = () => dispatch(store, options.brain, op, raw, key);
  const output = post && op !== 'commitBrain' ? await retryBusy(execute, 1000) : await execute();
  if (op === 'createRoutine' || op === 'setRoutineEnabled') worker.wake();
  json(response, 200, http[op].output.parse(output));
}

export async function startRuntime(options: RuntimeOptions) {
  if (!/^[A-Za-z0-9._~+/-]{32,256}={0,2}$/.test(options.token)) throw new Error('invalid_token');
  const expected = authorizationDigest('Bearer ' + options.token);
  mkdirSync(options.dataDir, { recursive: true, mode: 0o700 });
  const path = join(options.dataDir, 'runtime.sqlite');
  const store = options.openStore ? options.openStore(path, options.leaseMs) : new RuntimeStore(path, options.leaseMs);
  if (options.onCommit) store.onCommit(options.onCommit);
  let worker: Worker;
  let mcp: ReturnType<RuntimeStore['bindOperations']>;
  async function closeStorage() {
    try { await mcp?.sandbox.close(); } finally { store.close(); }
  }
  try {
    mcp = store.bindOperations(options.token, options.mcp);
    worker = new Worker(store, options, mcp);
  } catch (error) {
    await closeStorage();
    throw error;
  }
  const pending = new Set<Promise<void>>();
  const server = createServer({ requestTimeout: 15_000, headersTimeout: 10_000 }, (req, response) => {
    const request = route(req, response, expected, store, options, worker).catch(error => {
      if (response.destroyed) return;
      if (response.headersSent) return void response.destroy();
      const code = error instanceof RuntimeError ? error.code : 'internal';
      if (!req.complete) response.setHeader('Connection', 'close');
      json(response, status[code], { code });
    }).finally(() => pending.delete(request));
    pending.add(request);
  });
  server.maxConnections = 128;
  let closing: Promise<void> | undefined;
  async function shutdown() {
    server.close();
    server.closeAllConnections();
    try {
      await Promise.all([
        worker.close(),
        waitForCleanup(Promise.allSettled(pending), () => options.onDiagnostic?.('storage')),
      ]);
    } finally {
      await closeStorage();
    }
  }
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('listen_failed');
    return { port: address.port, store, close: () => closing ??= shutdown() };
  } catch (error) {
    await shutdown();
    throw error;
  }
}
