import type { ServerResponse } from 'node:http';
import { sse } from '@turnstone/shared';
import type { RuntimeStore } from './store.js';

export function subscribe(store: RuntimeStore, response: ServerResponse, threadId: string, cursor: number) {
  store.thread(threadId);
  response.writeHead(200, {
    'Content-Type': sse.contentType + '; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    'X-Accel-Buffering': 'no',
  });
  response.flushHeaders();

  let closed = false;
  let scheduled = false;
  let blocked: NodeJS.Timeout | undefined;
  const write = (frame: string) => {
    if (response.write(frame)) return true;
    blocked = setTimeout(() => response.destroy(), 10_000);
    response.once('drain', () => {
      clearTimeout(blocked);
      blocked = undefined;
      wake();
    });
    return false;
  };

  function wake() {
    if (closed || scheduled || blocked) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      if (closed || response.destroyed || blocked) return;
      try {
        const page = store.events(threadId, cursor);
        for (const event of page) {
          cursor = event.id;
          if (!write(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)) return;
        }
        if (page.length) wake();
      } catch {
        response.destroy();
      }
    });
  }

  const unsubscribe = store.onCommit(events => {
    if (events.some(event => event.threadId === threadId)) wake();
  });
  const poll = setInterval(wake, 1000);
  const keepalive = setInterval(() => {
    if (!blocked && !response.destroyed) write(': keepalive\n\n');
  }, 15_000);
  response.once('close', () => {
    closed = true;
    clearInterval(poll);
    clearInterval(keepalive);
    clearTimeout(blocked);
    unsubscribe();
  });
  wake();
}
