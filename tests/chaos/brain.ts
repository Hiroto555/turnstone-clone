import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  BrainCommitSchema, BrainFrontmatterSchema, BrainResultSchema, BrainSnapshotSchema,
  type BrainEntry, type BrainScope, type BrainSnapshot, type BrainStore,
} from '../../packages/shared/dist/index.js';
import { publish, type Phase } from './atomic.js';
import { killAt } from './harness.js';

export interface BrainTarget {
  store: BrainStore;
  restart(): Promise<BrainStore>;
  edit(scope: BrainScope, entries: BrainEntry[]): Promise<void>;
  notify(scope: BrainScope): Promise<void>;
  writes(scope: BrainScope): number;
  crash(scope: BrainScope, entries: BrainEntry[], point: Phase): Promise<void>;
}

const hash = (text: string) => createHash('sha256').update(text).digest('hex');

// JSON is a YAML subset. Only the controlled entry fixtures need to round-trip.
function encode(snapshot: BrainSnapshot, entries: BrainEntry[], revision: number) {
  const { scope, version, tombstones } = snapshot;
  const header = JSON.stringify({ scope, version, revision, tombstones });
  return '---\n' + header + '\n---\n' +
    entries.map(e => '<!-- entry:' + e.id + ' -->\n' + e.markdown + '\n').join('');
}

export function referenceBrain(dir: string): BrainTarget {
  mkdirSync(join(dir, 'brain/bots'), { recursive: true });
  const path = (scope: BrainScope) => join(dir, 'brain',
    scope.kind === 'shared' ? 'shared.md' : 'bots/' + scope.botId + '.md');
  const writes = new Map<string, number>();
  const listeners = new Map<string, Set<(snapshot: BrainSnapshot) => void>>();
  const seen = new Map<string, string>();

  function read(scope: BrainScope): BrainSnapshot {
    const file = path(scope);
    const meta = file + '.state';
    const previous: BrainSnapshot | undefined = existsSync(meta)
      ? BrainSnapshotSchema.parse(JSON.parse(readFileSync(meta, 'utf8'))) : undefined;
    const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
    const [, header] = text.split('\n');
    const front = BrainFrontmatterSchema.parse(header ? JSON.parse(header) :
      { scope, version: 1, revision: previous?.revision ?? 0, tombstones: [] });
    if (path(front.scope) !== file) throw new Error('Scope mismatch');
    const entries = Array.from(text.matchAll(/^<!-- entry:([\w-]+) -->\n(.*)$/gm),
      ([, id, markdown]) => ({ id, markdown }));
    const dead = new Map(front.tombstones.map(t => [t.id, t]));
    for (const t of previous?.tombstones ?? []) dead.set(t.id, t);
    for (const e of previous?.entries ?? []) {
      if (!entries.some(item => item.id === e.id) && !dead.has(e.id)) {
        dead.set(e.id, { id: e.id, revision: previous!.revision + 1, deletedAt: Date.now() });
      }
    }
    const snapshot = BrainSnapshotSchema.parse({
      ...front, entries, tombstones: [...dead.values()], digest: hash(text),
    });
    if (previous?.digest !== snapshot.digest) publish(meta, JSON.stringify(snapshot));
    return snapshot;
  }

  function open(): BrainStore {
    return {
      async read(scope) { return read(scope); },
      async commit(input) {
        const { base, changes } = BrainCommitSchema.parse(input);
        const disk = read(base.scope);
        const entries = new Map(disk.entries.map(e => [e.id, e]));
        const conflicts = [];
        for (const change of changes) {
          const id = change.op === 'put' ? change.entry.id : change.id;
          const before = base.entries.find(e => e.id === id)?.markdown;
          const now = entries.get(id)?.markdown;
          const next = change.op === 'put' ? change.entry.markdown : undefined;
          if (disk.tombstones.some(t => t.id === id) && next !== undefined) {
            conflicts.push({ id, reason: 'deleted' });
          } else if (next !== before && next !== now) {
            if (before !== now) conflicts.push({ id, reason: 'concurrent_edit' });
            else if (change.op === 'put') entries.set(id, change.entry);
            else entries.delete(id);
          }
        }
        const file = path(base.scope);
        if (JSON.stringify([...entries.values()]) !== JSON.stringify(disk.entries)) {
          publish(file, encode(disk, [...entries.values()], disk.revision + 1));
          writes.set(file, (writes.get(file) ?? 0) + 1);
          seen.set(file, hash(readFileSync(file, 'utf8')));
        }
        return BrainResultSchema.parse({ snapshot: read(base.scope), conflicts });
      },
      watch(scope, listener) {
        const file = path(scope);
        const group = listeners.get(file) ?? new Set();
        listeners.set(file, group);
        group.add(listener);
        return () => group.delete(listener);
      },
    };
  }

  return {
    store: open(),
    async restart() { listeners.clear(); seen.clear(); return open(); },
    async edit(scope, entries) {
      const disk = read(scope);
      const file = path(scope);
      const { atime, mtime } = statSync(file);
      writeFileSync(file, encode(disk, entries, disk.revision));
      utimesSync(file, atime, mtime);
    },
    async notify(scope) {
      const snapshot = read(scope);
      const file = path(scope);
      if (seen.get(file) === snapshot.digest) return;
      seen.set(file, snapshot.digest);
      listeners.get(file)?.forEach(listener => listener(snapshot));
    },
    writes: scope => writes.get(path(scope)) ?? 0,
    async crash(scope, entries, point) {
      const disk = read(scope);
      const text = encode(disk, entries, disk.revision + 1);
      await killAt(new URL('./atomic.ts', import.meta.url), { path: path(scope), text }, point);
    },
  };
}
