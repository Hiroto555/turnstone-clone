import { expect, onTestFinished, test } from 'vitest';
import type { RuntimeEvent } from '../../packages/shared/dist/index.js';
import { profile } from './harness.js';
import { inspect } from './probe.js';
import type { WorkerTarget } from './runtime.contract.js';
import type { Replay, Subscribe } from './sse.js';

async function* bytes(input: AsyncIterable<Uint8Array>) {
  for await (const chunk of input) {
    for (const byte of chunk) yield Uint8Array.of(byte);
  }
}

async function* interrupted(stream: AsyncIterable<Uint8Array>) {
  // Close just before the blank line of the third data frame, not a chunk boundary.
  let line = '';
  let count = 0;
  for await (const byte of bytes(stream)) {
    yield byte;
    line += String.fromCharCode(byte[0]!);
    if (line.endsWith('\n')) {
      if (line.startsWith('data:') && ++count === 3) return;
      line = '';
    }
  }
  throw new Error('Missing third data frame');
}

export function sseContracts(
  open: (dir: string) => WorkerTarget | Promise<WorkerTarget>, replay: Replay, subscribe: Subscribe,
) {
  test('Goose #7834 / LangGraph #9483: partial frame, 502, EOF, replay + live, cross-thread gaps', async () => {
    const dir = profile();
    let worker = await open(dir);
    onTestFinished(() => worker.close());
    await worker.start('run', 't');
    await worker.start('other', 'u');
    const lease = (await worker.claim('run', 'owner'))!;
    await worker.apply(lease, 'delta', '東京[0]');
    const expected = () => inspect(dir).events.filter(e => e.threadId === 't');
    const applied: RuntimeEvent[] = [];
    const client = subscribe('t', event => applied.push(event));
    const cursor = () => client.headers().get('Last-Event-ID');
    expect(cursor()).toBeNull();
    await client.consume(interrupted(replay(dir, 't', client.headers())));
    expect(applied).toEqual(expected().slice(0, 2));
    expect(cursor()).toBe(String(expected()[1]!.id));
    expect(expected()[1]!.id).toBeGreaterThan(expected()[0]!.id + 1);

    await worker.close();
    worker = await open(dir);
    const headers = client.headers();
    await expect(client.consume({
      async *[Symbol.asyncIterator]() { yield Buffer.from(': proxy\n\n'); throw new Error('502'); },
    })).rejects.toThrow('502');
    expect(cursor()).toBe(headers.get('Last-Event-ID'));
    await client.consume(bytes(replay(dir, 't', client.headers())));
    expect(applied).toEqual(expected());
    expect(cursor()).toBe(String(expected()[2]!.id));
    expect(inspect(dir).runs[0]!.status).toBe('running');

    // Simulate a proxy delivering an already applied frame on the next connection.
    await client.consume(replay(dir, 't', headers));
    expect(applied).toEqual(expected());
    for (let i = 0; i < 4; i++) expect(await worker.apply(lease, 'delta', '同じ')).toBe(true);
    const from = client.headers();
    async function* live() {
      let appended = false;
      for await (const chunk of bytes(replay(dir, 't', from))) {
        yield chunk;
        if (!appended && applied.length === 4) {
          appended = true;
          expect(await worker.apply(lease, 'finish', '完了')).toBe(true);
        }
      }
      expect(appended).toBe(true);
    }
    await client.consume(live());
    expect(applied).toEqual(expected());
    expect(applied.filter(e => e.type === 'message.created')).toHaveLength(1);
    expect(cursor()).toBe(String(expected().at(-1)!.id));
    expect(inspect(dir).runs).toHaveLength(2);
    const fresh: RuntimeEvent[] = [];
    const wire: Buffer[] = [];
    async function* capture() {
      for await (const chunk of replay(dir, 't', from)) {
        wire.push(Buffer.from(chunk));
        yield chunk;
      }
    }
    await subscribe('t', event => fresh.push(event)).consume(capture());
    const ids = Array.from(Buffer.concat(wire).toString().matchAll(/^id: *(\d+)\r?$/gm), m => Number(m[1]));
    expect(ids).toEqual(expected().slice(3).map(e => e.id));
    expect(fresh).toEqual(expected().slice(3));
  });

  test('disconnect inside a UTF-8 sequence discards the partial decoder, not the next frame', async () => {
    const event: RuntimeEvent = {
      type: 'run.delta', id: 41, threadId: 't', runId: 'r', createdAt: 1, attempt: 1, text: '東京[0]',
    };
    const frame = Buffer.from('id: 41\nevent: run.delta\ndata: ' + JSON.stringify(event) + '\n\n');
    const received: RuntimeEvent[] = [];
    const client = subscribe('t', e => received.push(e));
    await client.consume({ async *[Symbol.asyncIterator]() { yield frame.subarray(0, frame.indexOf('東') + 1); } });
    expect(received).toEqual([]);
    expect(client.headers().has('Last-Event-ID')).toBe(false);
    await client.consume({ async *[Symbol.asyncIterator]() { yield Buffer.concat([frame, frame]); } });
    expect(received).toEqual([event]);
    expect(client.headers().get('Last-Event-ID')).toBe('41');
  });

  test('application failure must not acknowledge a frame', async () => {
    const dir = profile();
    const worker = await open(dir);
    onTestFinished(() => worker.close());
    await worker.start();
    const client = subscribe('thread', () => { throw new Error('render failed'); });
    await expect(client.consume(replay(dir, 'thread', client.headers()))).rejects.toThrow('render failed');
    expect(client.headers().has('Last-Event-ID')).toBe(false);
  });
}
