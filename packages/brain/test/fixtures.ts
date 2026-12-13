import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';
import { createBrainStore, type BrainChange, type BrainOptions, type BrainScope } from '../src/index.js';

export const shared = { kind: 'shared' } as const;
export const bot = (botId: string): BrainScope => ({ kind: 'bot', botId });
export const put = (id: string, markdown = id): BrainChange => ({ op: 'put', entry: { id, markdown } });
export const del = (id: string): BrainChange => ({ op: 'delete', id });

export async function fixture(options?: BrainOptions) {
  // Match profileRoot even when macOS exposes /private/var through /var.
  // Otherwise low-level writes fail the directory guard before the injected fault.
  const root = await realpath(await mkdtemp(join(tmpdir(), 'turnstone-brain-')));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const path = join(root, 'brain', 'shared.md');
  const store = createBrainStore(root, options);
  async function seed(...changes: BrainChange[]) {
    const base = await store.read(shared);
    return (await store.commit({ base, changes })).snapshot;
  }
  return { root, store, path, seed };
}
