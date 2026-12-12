import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { sse, type RuntimeEvent } from '../../packages/shared/dist/index.js';

export interface Subscriber {
  headers(): Headers;
  consume(stream: AsyncIterable<Uint8Array>): Promise<void>;
}

export type Subscribe = (thread: string, apply: (event: RuntimeEvent) => void) => Subscriber;
export type Replay = (dir: string, thread: string, headers: Headers) => AsyncIterable<Uint8Array>;

export const subscriber: Subscribe = (thread, apply) => {
  let cursor = 0;
  return {
    headers: () => new Headers(cursor ? { [sse.cursorHeader]: String(cursor) } : {}),
    async consume(stream) {
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let pending = '';
      for await (const chunk of stream) {
        pending += decoder.decode(chunk, { stream: true });
        const frames = pending.split(/\r?\n\r?\n/);
        pending = frames.pop()!;
        for (const frame of frames) {
          const lines = frame.split(/\r?\n/);
          const data = lines.filter(l => l.startsWith('data:')).map(l => l.slice(5).trimStart());
          if (!data.length) continue;
          const id = sse.cursor.parse(lines.find(l => l.startsWith('id:'))?.slice(3).trim());
          const event = sse.event.parse(JSON.parse(data.join('\n')));
          if (event.id !== id || event.threadId !== thread) throw new Error('SSE envelope mismatch');
          if (id <= cursor) continue;
          apply(event);
          cursor = id;
        }
      }
      // Bare EOF is not a commit, even if the last data line was valid JSON.
    },
  };
};

export const replay: Replay = async function* (dir, thread, headers) {
  let cursor = sse.cursor.parse(headers.get(sse.cursorHeader) ?? '0');
  const db = new DatabaseSync(join(dir, 'runtime.sqlite'), { readOnly: true });
  try {
    const page = db.prepare('SELECT * FROM events WHERE thread_id=? AND id>? ORDER BY id LIMIT 2');
    for (;;) {
      const rows = page.all(thread, cursor);
      if (!rows.length) return;
      yield Buffer.from(': heartbeat\r\n\r\n');
      for (const row of rows) {
        const event = sse.event.parse({
          id: row.id, threadId: thread, createdAt: row.created_at, type: row.type,
          ...(row.run_id === null ? {} : { runId: row.run_id }), ...JSON.parse(String(row.payload)),
        });
        yield Buffer.from(`id: ${event.id}\r\nevent: ${event.type}\r\ndata: ${JSON.stringify(event)}\r\n\r\n`);
        cursor = event.id;
      }
    }
  } finally {
    db.close();
  }
};
