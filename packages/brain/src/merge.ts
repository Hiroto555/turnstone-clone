import type { BrainResult, BrainSnapshot, BrainStore } from '@turnstone/shared';
import { validateMarkdown } from './document.js';

export type Commit = Parameters<BrainStore['commit']>[0];

export function merge(
  { base, changes }: Commit,
  disk: BrainSnapshot,
  missing: boolean,
): BrainResult {
  const original = new Map(base.entries.map(e => [e.id, e.markdown]));
  const entries = new Map(disk.entries.map(e => [e.id, e.markdown]));
  const deleted = new Set(disk.tombstones.map(t => t.id));
  const tombstones = [...disk.tombstones];
  const proposed = new Map<string, string | undefined>();
  const conflicts: BrainResult['conflicts'] = [];
  for (const change of changes) {
    if (change.op === 'put') {
      validateMarkdown(change.entry.markdown);
      proposed.set(change.entry.id, change.entry.markdown);
    } else {
      proposed.set(change.id, undefined);
    }
  }

  const revision = disk.revision + 1;
  let changed = false;
  for (const [id, value] of proposed) {
    const current = entries.get(id);
    const before = original.get(id);
    if (current === value || value === before) continue;
    if (deleted.has(id) || (missing && base.revision < disk.revision)) {
      conflicts.push({ id, reason: 'deleted' });
    } else if (current !== before) {
      conflicts.push({ id, reason: 'concurrent_edit' });
    } else {
      changed = true;
      if (value === undefined) {
        entries.delete(id);
        tombstones.push({ id, revision, deletedAt: Date.now() });
      } else {
        entries.set(id, value);
      }
    }
  }
  const snapshot = changed ? {
    ...disk, revision, tombstones,
    entries: Array.from(entries, ([id, markdown]) => ({ id, markdown })),
  } : disk;
  return { snapshot, conflicts };
}
