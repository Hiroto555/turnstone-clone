import { randomBytes } from 'node:crypto';
import { startRuntime } from '@turnstone/core-runtime';

process.once('message', async ({ dataDir, poison }: { dataDir: string; poison: string }) => {
  await startRuntime({
    dataDir, token: randomBytes(32).toString('hex'), leaseMs: 500, sweepMs: 25,
    onCommit(events) {
      // First death includes an innocent in-flight sibling. Replays must isolate them.
      if (events.some(e => e.type === 'run.delta' && e.runId === poison)) {
        process.send!('streaming');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      }
    },
  });
});
