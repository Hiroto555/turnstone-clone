import { join } from 'node:path';
import { createBrainStore } from '@turnstone/brain';
import { RuntimeStore } from '@turnstone/core-runtime';
import type { ApiInput } from '@turnstone/shared';

type Start = { dir: string; summary: ApiInput<'commitBrain'> };

process.once('message', async ({ dir, summary }: Start) => {
  const core = new RuntimeStore(join(dir, 'runtime.sqlite'));
  let publications = 0;
  const brain = createBrainStore(dir, {
    onPublication(_, phase) {
      if (phase !== 'published' || ++publications !== 2) return;
      process.send!('summary-published');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    },
  });
  // Reserve both keys before the first file write finishes. Only the scope queue orders them.
  await Promise.all([
    core.commitBrain(brain, 'human', { base: summary.base, changes: [{ op: 'delete', id: 'x' }] }),
    core.commitBrain(brain, 'summary', summary),
  ]);
  throw new Error('Missed summary publication barrier');
});
