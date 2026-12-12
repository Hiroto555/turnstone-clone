import {
  ApiErrorSchema, IdempotencyKeySchema, http, idempotencyHeader, sse,
  type ApiOutput, type Operation, type RuntimeEvent,
} from '@turnstone/shared';
import type { Notice } from './bridge.js';
import { eventFilter, publicData } from './privacy.js';

export interface Endpoint { port: number; token: string }

function request(endpoint: Endpoint, path: string, init: RequestInit) {
  return fetch('http://127.0.0.1:' + endpoint.port + path, {
    ...init, redirect: 'error',
    headers: { ...init.headers, Authorization: 'Bearer ' + endpoint.token },
  });
}

export class RuntimeError extends Error {}

export async function callCore<K extends Operation>(
  endpoint: Endpoint, operation: K, args: unknown[], signal = AbortSignal.timeout(15_000),
): Promise<ApiOutput<K>> {
  const { method, path, input, output } = http[operation];
  if (args.length !== (method === 'GET' ? 1 : 2)) throw new RuntimeError('invalid_request');
  const data = input.parse(args[0]);
  const body = JSON.stringify(data);
  if (Buffer.byteLength(body) > 2 ** 20) throw new RuntimeError('invalid_request');
  if (operation === 'commitBrain' && body !== JSON.stringify(publicData(data, [endpoint.token]))) {
    throw new RuntimeError('masked_brain');
  }
  const response = method === 'GET'
    ? await request(endpoint, path + '?' + new URLSearchParams(data as Record<string, string>), { signal })
    : await request(endpoint, path, {
      method, body, signal,
      headers: { 'Content-Type': 'application/json', [idempotencyHeader]: IdempotencyKeySchema.parse(args[1]) },
    });
  if (!response.ok) throw new RuntimeError(ApiErrorSchema.parse(await response.json()).code);
  const parsed = output.parse(await response.json());
  const safe = publicData(parsed, [endpoint.token]);
  if ((operation === 'readBrain' || operation === 'commitBrain') &&
      JSON.stringify(parsed) !== JSON.stringify(safe)) {
    throw new RuntimeError(operation === 'commitBrain' ? 'masked_result' : 'masked_brain');
  }
  return output.parse(safe) as ApiOutput<K>;
}

function frame(block: string, threadId: string): RuntimeEvent | undefined {
  const data: string[] = [];
  let id, type;
  for (const line of block.split(/\r?\n/)) {
    const value = line.slice(line.indexOf(':') + 1).replace(/^ /, '');
    if (line.startsWith('data:')) data.push(value);
    if (line.startsWith('id:')) id = value;
    if (line.startsWith('event:')) type = value;
  }
  if (!data.length) return;
  const event = sse.event.parse(JSON.parse(data.join('\n')));
  if (id !== String(event.id) || (type && type !== event.type) || event.threadId !== threadId) {
    throw new Error('Invalid event');
  }
  return event;
}

export async function* readEvents(response: Response, threadId: string, heartbeat?: () => void) {
  if (!response.ok || !response.body ||
    response.headers.get('content-type')?.split(';')[0]?.trim() !== sse.contentType) {
    throw new Error('Stream unavailable');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      heartbeat?.();
      pending += decoder.decode(value, { stream: true });
      const blocks = pending.split(/\r?\n\r?\n/);
      pending = blocks.pop()!;
      // A 1 MiB assistant message can expand sixfold when JSON-escaped.
      const limit = 8 * 2 ** 20;
      if (pending.length > limit) throw new Error('Frame too large');
      for (const block of blocks) {
        if (block.length > limit) throw new Error('Frame too large');
        const event = frame(block, threadId);
        if (event) yield event;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function waitForRetry(backoff: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    if (signal.aborted) return resolve();
    const jitter = Math.round(backoff * (0.5 + Math.random() / 2));
    const timer = setTimeout(done, jitter);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done);
  });
}

export async function follow(
  endpoint: () => Endpoint, threadId: string, cursor: number, signal: AbortSignal,
  publish: (notice: Notice) => void, resumes?: EventTarget,
) {
  let backoff = 300;
  const tokens: string[] = [];
  const filter = eventFilter(tokens);
  async function connect(attempt: AbortSignal) {
    const connection = new AbortController();
    const timeout = setTimeout(() => connection.abort(), 60_000);
    try {
      const server = endpoint();
      if (tokens[0] !== server.token) {
        // Keep split-frame context across a Core restart, including its previous bearer.
        tokens.unshift(server.token);
        if (tokens.length > 2) tokens.pop();
      }
      const response = await request(server, sse.path + '?' + new URLSearchParams({ threadId }), {
        headers: { Accept: sse.contentType, [sse.cursorHeader]: String(cursor) },
        signal: AbortSignal.any([attempt, connection.signal]),
      });
      if (!response.ok || !response.headers.get('content-type')?.startsWith(sse.contentType)) {
        throw new Error('Offline');
      }
      if (attempt.aborted) return;
      publish({ connection: 'live' });
      for await (const event of readEvents(response, threadId, () => timeout.refresh())) {
        if (attempt.aborted) return;
        if (event.id <= cursor) continue;
        publish({ event: sse.event.parse(filter(event)) });
        cursor = event.id;
        backoff = 300;
      }
    } catch {
      // Do not expose response bodies, URLs or transport errors.
    } finally {
      clearTimeout(timeout);
      connection.abort();
    }
  }

  // Wake interrupts either the old socket or its retry, never starts a second loop.
  while (!signal.aborted) {
    const wake = new AbortController();
    const resume = () => wake.abort();
    const attempt = AbortSignal.any([signal, wake.signal]);
    resumes?.addEventListener('resume', resume);
    try {
      await connect(attempt);
      if (signal.aborted) return;
      publish({ connection: 'reconnecting' });
      await waitForRetry(backoff, attempt);
    } finally {
      resumes?.removeEventListener('resume', resume);
    }
    if (wake.signal.aborted) {
      backoff = 300;
      await waitForRetry(backoff, signal);
    } else {
      backoff = Math.min(backoff * 2, 10_000);
    }
  }
}
