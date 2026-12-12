import { createBrainStore, type BrainScope, type PublicationPhase } from '@turnstone/brain';
import type { BrainEntry } from '@turnstone/shared';

interface Start { dir: string; scope: BrainScope; entries: BrainEntry[]; point: PublicationPhase }

process.once('message', async ({ dir, scope, entries, point }: Start) => {
  const store = createBrainStore(dir, {
    onPublication(_, phase) {
      if (phase !== point) return;
      process.send!(phase);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    },
  });
  const base = await store.read(scope);
  await store.commit({ base, changes: entries.map(entry => ({ op: 'put', entry })) }, 'publication');
  throw new Error('Missed publication barrier');
});
