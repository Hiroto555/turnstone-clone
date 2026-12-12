import { randomBytes } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { RuntimeStore, startRuntime, type Step } from '@turnstone/core-runtime';

interface Start { dataDir: string; root: string; steps: Step[]; point?: 'secondEdge' | 'parallel' | 'lastCommit' }

process.once('message', async ({ dataDir, root, steps, point }: Start) => {
  const waiting = new Map<string, () => void>();
  const park = () => {
    process.send!(point!);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  };
  class Store extends RuntimeStore {
    constructor(path: string) {
      super(path, 750);
      if (point !== 'secondEdge') return;
      this.db.function('park', () => { park(); return null; });
      this.db.exec(`CREATE TEMP TRIGGER park_fanout AFTER INSERT ON delegations
        WHEN NEW.ordinal=1 BEGIN SELECT park(); END`);
    }
  }
  let completed = 0;
  const runtime = await startRuntime({
    dataDir, token: randomBytes(32).toString('hex'), openStore: path => new Store(path), sweepMs: 20, concurrency: 3,
    delegate: () => steps,
    providers: [{
      id: 'mock',
      async *stream({ runId, messages }) {
        if (runId === root) {
          const inputs = messages.slice(2).map(m => JSON.parse(m.content.slice(m.content.indexOf('"'))));
          appendFileSync(join(dataDir, 'summaries'), JSON.stringify(inputs) + '\n', { flush: true });
          yield { type: 'done', text: inputs.join('+') };
          return;
        }
        const key = messages.at(-1)!.content;
        if (point) {
          // Require all three streams to be open, then commit in reverse plan order.
          await new Promise<void>(resolve => {
            waiting.set(key, resolve);
            if (waiting.size === 3) waiting.get('c')!();
          });
        }
        yield { type: 'done', text: 'result-' + key };
      },
    }],
    onCommit(events) {
      for (const event of events) {
        if (event.type === 'run.status' && event.runId !== root && event.status === 'succeeded') {
          completed++;
          if (point === 'lastCommit' && completed === 3) park();
        }
        if (event.type === 'delegation.resolved' && point) {
          if (point === 'parallel') park();
          waiting.get(completed === 1 ? 'b' : 'a')!();
        }
      }
    },
  });
  while (!['failed', 'succeeded', 'cancelled'].includes(runtime.store.getRun(root).status))
    await new Promise(resolve => setTimeout(resolve, 20));
  await setImmediate();
  await runtime.close();
  process.disconnect();
});
