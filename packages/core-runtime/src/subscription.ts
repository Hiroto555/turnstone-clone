import { sse, type RuntimeEvent } from '@turnstone/shared';

/** Keep one cursor per view. Only a complete frame applied successfully advances it. */
export function eventSubscription(threadId: string, apply: (event: RuntimeEvent) => void, after = 0) {
  let cursor = sse.cursor.parse(String(after));
  return {
    headers: () => new Headers(cursor ? { [sse.cursorHeader]: String(cursor) } : {}),
    async consume(stream: AsyncIterable<Uint8Array>) {
      const decoder = new TextDecoder('utf-8', { fatal: true });
      let pending = '';
      for await (const chunk of stream) {
        pending += decoder.decode(chunk, { stream: true });
        const frames = pending.split(/\r?\n\r?\n/);
        pending = frames.pop()!;
        for (const frame of frames) {
          const lines = frame.split(/\r?\n/);
          const fields = (name: string) => lines.filter(line => line.startsWith(name + ':'))
            .map(line => line.slice(name.length + 1).trimStart());
          const data = fields('data');
          if (!data.length) continue;
          const id = sse.cursor.parse(fields('id').at(-1));
          const event = sse.event.parse(JSON.parse(data.join('\n')));
          if (id !== event.id || threadId !== event.threadId || fields('event').at(-1) !== event.type)
            throw new Error('invalid_event');
          if (id <= cursor) continue;
          await apply(event);
          cursor = id;
        }
      }
    },
  };
}
