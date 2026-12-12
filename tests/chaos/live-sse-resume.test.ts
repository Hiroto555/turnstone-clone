import { expect, onTestFinished, test, vi } from 'vitest';
import { eventSubscription, sse, type RuntimeEvent } from '@turnstone/core-runtime';
import { profile } from './harness.js';
import { serveReplay } from './live-runtime.js';
import { inspect } from './probe.js';

test('resume a live final frame interrupted after a commit during paged SSE replay', async () => {
  const dir = profile();
  const server = await serveReplay(dir);
  onTestFinished(() => server.close());
  const { store } = server;
  const { id: botId } = store.createBot('bot', { name: 'bot', provider: 'mock', model: 'test', instructions: '' });
  const { id: threadId } = store.createThread('thread', { botId });
  const run = store.startRun('start', { threadId, prompt: 'review' });
  const lease = store.claim('writer', run.id)!;
  for (let i = 0; i < 150; i++) store.delta(lease, 'history-' + i);
  const history = inspect(dir).events;
  const answer = '東'.repeat(100_000);
  const firstByte = Buffer.from(answer)[0]!;

  // Commit after the server sent a page but before it has read the historical tail.
  const read = store.events.bind(store);
  let boundary = 0;
  const pages = vi.spyOn(store, 'events').mockImplementation((thread, after, limit) => {
    const page = read(thread, after, limit);
    if (after && !boundary) {
      boundary = page.at(-1)!.id;
      store.delta(lease, 'live');
      store.complete(lease, answer);
    }
    return page;
  });
  onTestFinished(() => { pages.mockRestore(); });

  const applied: RuntimeEvent[] = [];
  const client = eventSubscription(threadId, event => applied.push(event));
  async function* stream(interrupt: boolean, wire: Buffer[]) {
    const headers = client.headers();
    headers.set('Authorization', server.authorization);
    const res = await fetch(server.url + sse.path + '?threadId=' + threadId, {
      headers, signal: AbortSignal.timeout(8000),
    });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) throw new Error('Early EOF');
        const chunk = Buffer.from(value);
        // All preceding frames are ASCII. Cut inside the first UTF-8 character
        // of the newly committed answer, independent of HTTP chunk boundaries.
        const cut = interrupt ? chunk.indexOf(firstByte) : -1;
        const bytes = cut < 0 ? chunk : chunk.subarray(0, cut + 1);
        wire.push(bytes);
        yield bytes;
        const last = applied.at(-1);
        if (cut >= 0 || (last?.type === 'run.status' && last.status === 'succeeded')) return;
      }
    } finally {
      await reader.cancel();
    }
  }

  const first: Buffer[] = [];
  await client.consume(stream(true, first));
  expect(boundary).toBeGreaterThan(0);
  expect(boundary).toBeLessThan(history.at(-1)!.id);
  const { events, messages } = inspect(dir);
  const live = events[history.length]!;
  expect(live).toMatchObject({ type: 'run.delta', text: 'live' });
  expect(applied).toEqual([...history, live]);
  expect(client.headers().get('Last-Event-ID')).toBe(String(live.id));
  const frames = Buffer.concat(first).toString().split('\n\n');
  const partial = frames.pop()!;
  expect(partial).toContain('event: message.created');
  expect(partial).toContain('id: ' + events[history.length + 1]!.id + '\n');
  const wireIds = (text: string) => Array.from(text.matchAll(/^id: (\d+)$/gm), m => Number(m[1]));
  expect(wireIds(frames.join('\n\n'))).toEqual(applied.map(e => e.id));

  const resumed: Buffer[] = [];
  await client.consume(stream(false, resumed));
  const ids = wireIds(Buffer.concat(resumed).toString());
  expect(ids).toEqual(events.slice(history.length + 1).map(e => e.id));
  expect(applied).toEqual(events);
  expect(client.headers().get('Last-Event-ID')).toBe(String(events.at(-1)!.id));
  const delivered = applied.flatMap(e => e.type === 'message.created' && e.message.role === 'assistant' ? [e.message] : []);
  expect(delivered).toEqual(messages.filter(m => m.role === 'assistant'));
  expect(delivered).toMatchObject([{ runId: run.id, content: answer }]);
});
