import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { RuntimeStore, StaleLease, sse, startRuntime } from '@turnstone/core-runtime';
import type { WorkerTarget } from './runtime.contract.js';
import type { Replay } from './sse.js';

class FixtureStore extends RuntimeStore {
  time = 1000;
  protected override now() { return this.time; }

  // The step contracts start at a single queued event, without an interactive user message.
  seed(id: string, thread: string) {
    this.transaction(now => {
      this.run("INSERT OR IGNORE INTO bots VALUES ('lead','lead','','mock','test',0),('bot','bot','','mock','test',0)");
      this.run("INSERT OR IGNORE INTO threads VALUES (?,?,?)", thread, 'lead', now);
      this.run("INSERT INTO runs(id,thread_id,bot_id,prompt,status,available_at,created_at,updated_at) " +
        "VALUES (?,?,'lead','PR #42','queued',?,?,?)", id, thread, now, now, now);
      this.append(thread, id, now, { type: 'run.status', status: 'queued', errorCode: null });
    });
  }
}

function accepted(operation: () => void) {
  try {
    operation();
    return true;
  } catch (error) {
    if (error instanceof StaleLease) return false;
    throw error;
  }
}

export function openWorker(dir: string): WorkerTarget {
  const store = new FixtureStore(join(dir, 'runtime.sqlite'), 100);
  return {
    get now() { return store.time; },
    set now(value) { store.time = value; },
    start: (id = 'parent', thread = 'thread') => store.seed(id, thread),
    claim: (id, owner) => store.claim(owner, id),
    cancel(id) { store.cancelRun('cancel-' + id, { runId: id }); },
    delegate: lease => accepted(() => store.delegate(lease, {
      childBotId: 'bot', stepKey: 'review', prompt: 'PR #42',
    })),
    endTurn: lease => accepted(() => store.fail(lease, 'invalid_response')),
    apply: (lease, action, text = 'review #42') => accepted(() => {
      switch (action) {
        case 'heartbeat': return store.heartbeat(lease);
        case 'delta': return store.delta(lease, text);
        case 'finish': return store.complete(lease, text);
        case 'release': return store.retry(lease);
        case 'fail': return store.fail(lease, 'invalid_response');
      }
    }),
    reconcile() { store.reconcile(); },
    close: () => store.close(),
  };
}

// Keep the HTTP server's worker before the first available_at. The separate
// manual worker owns the test clock and can append while the socket is open.
export async function serveReplay(dataDir: string) {
  const token = randomBytes(32).toString('hex');
  const server = await startRuntime({
    dataDir, token, openStore(path) {
      const store = new FixtureStore(path);
      store.time = 0;
      return store;
    },
  });
  return { ...server, url: 'http://127.0.0.1:' + server.port, authorization: 'Bearer ' + token };
}

export const httpReplay: Replay = async function* (dir, thread, headers) {
  const runtime = await serveReplay(dir);
  const request = new Headers(headers);
  request.set('Authorization', runtime.authorization);
  try {
    const response = await fetch(runtime.url + sse.path + '?threadId=' + thread, {
      headers: request, signal: AbortSignal.timeout(8000),
    });
    if (!response.ok || !response.headers.get('content-type')?.startsWith(sse.contentType))
      throw new Error('Bad event stream: ' + response.status);
    const reader = response.body!.getReader();
    try {
      let cursor = Number(headers.get(sse.cursorHeader) ?? 0);
      let pending = '';
      while (runtime.store.events(thread, cursor, 1).length) {
        const { value, done } = await reader.read();
        if (done) throw new Error('Early EOF');
        yield value;
        // Recheck the tail after each yield, including writes during replay.
        const frames = (pending + Buffer.from(value).toString('latin1')).split(/\r?\n\r?\n/);
        pending = frames.pop()!;
        for (const frame of frames) {
          const id = /^id: *(\d+)\r?$/m.exec(frame);
          if (id) cursor = Number(id[1]);
        }
      }
    } finally {
      await reader.cancel();
    }
  } finally {
    await runtime.close();
  }
};
