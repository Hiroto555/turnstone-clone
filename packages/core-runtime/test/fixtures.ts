import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { onTestFinished } from 'vitest';
import { http, sse, type ApiInput, type ApiOutput, type Operation, type RuntimeEvent } from '@turnstone/shared';
import { RuntimeStore, startRuntime, type RuntimeOptions } from '../src/index.js';

export const token = randomBytes(32).toString('hex');
export const headers = { Authorization: 'Bearer ' + token };
export const bot = { name: 'Test', model: 'test', provider: 'mock', instructions: '' } as const;

export function profile() {
  const dir = mkdtempSync(join(tmpdir(), 'turnstone-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function database(dir: string) {
  const db = new DatabaseSync(join(dir, 'runtime.sqlite'));
  onTestFinished(() => db.close());
  return db;
}

export function seed(store: RuntimeStore) {
  const parent = store.createBot('parent', bot);
  const child = store.createBot('child', { ...bot, name: 'Child' });
  const { id: threadId } = store.createThread('thread', { botId: parent.id });
  const step = { childBotId: child.id, stepKey: 'investigate', prompt: 'child prompt' };
  const input = { threadId, prompt: 'root prompt' };
  return { parent, child, threadId, step, input };
}

export async function serve(options: Partial<RuntimeOptions> = {}) {
  const dataDir = profile();
  const runtime = await startRuntime({ dataDir, token, sweepMs: 25, ...options });
  onTestFinished(() => runtime.close());
  return { ...runtime, dataDir, ...client(runtime.port) };
}

export function client(port: number) {
  const url = 'http://127.0.0.1:' + port;
  async function call<K extends Operation>(op: K, input: ApiInput<K>, key: string = randomUUID()): Promise<ApiOutput<K>> {
    const { path, method, output } = http[op];
    const response = method === 'GET'
      ? await fetch(url + path + '?' + new URLSearchParams(input as Record<string, string>), { headers })
      : await fetch(url + path, { method, headers: { ...headers, 'Content-Type': 'application/json',
        'Idempotency-Key': key }, body: JSON.stringify(input) });
    if (!response.ok) throw new Error(op + ': ' + response.status);
    return output.parse(await response.json()) as ApiOutput<K>;
  }
  async function stream(threadId: string, after = 0) {
    const response = await fetch(url + sse.path + '?threadId=' + threadId, {
      headers: { ...headers, 'Last-Event-ID': String(after) }, signal: AbortSignal.timeout(5000),
    });
    if (!response.ok || !response.headers.get('content-type')?.startsWith(sse.contentType))
      throw new Error('unexpected SSE response');
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    return {
      reader,
      async take(count: number) {
        const items: RuntimeEvent[] = [];
        while (items.length < count) {
          const end = buffer.indexOf('\n\n');
          if (end < 0) {
            const chunk = await reader.read();
            if (chunk.done) throw new Error('stream ended early');
            buffer += chunk.value;
            continue;
          }
          const frame = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (frame.startsWith(':')) continue;
          const [id, type, data] = frame.split('\n');
          const event = sse.event.parse(JSON.parse(data!.slice(6)));
          if (id !== 'id: ' + event.id || type !== 'event: ' + event.type) throw new Error('bad frame');
          items.push(event);
        }
        return items;
      },
    };
  }
  return { call, stream, url };
}
