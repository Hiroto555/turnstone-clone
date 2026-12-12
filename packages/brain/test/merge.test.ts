import { readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { createBrainStore } from '../src/index.js';
import { del, fixture, put, shared } from './fixtures.js';

it('recovers deleted IDs from the base after rebuilding a missing index', async () => {
  const { seed, root, path } = await fixture();
  const base = await seed(put('a'), put('b'));
  await writeFile(path, (await readFile(path, 'utf8')).replace('<!-- entry:a -->\na\n', ''));
  await unlink(join(root, 'brain/.shared.md.state.json'));
  const restarted = createBrainStore(root);
  await restarted.read(shared);
  const result = await restarted.commit({ base, changes: [put('a', 'old'), put('b', 'new')] });
  expect(result.conflicts).toEqual([{ id: 'a', reason: 'deleted' }]);
  expect(result.snapshot.tombstones.map(t => t.id)).toEqual(['a']);
  expect(result.snapshot.entries).toEqual([{ id: 'b', markdown: 'new' }]);
});

it('rejects an altered base without poisoning the deletion history', async () => {
  const { store, seed } = await fixture();
  const base = await seed(put('a'));
  const altered = { ...base, entries: [{ id: 'b', markdown: 'x' }] };
  await expect(store.commit({ base: altered, changes: [put('b')] })).rejects.toThrow();
  expect(await store.read(shared)).toEqual(base);
});

it('treats unchanged puts as no-ops when the human removed the last item', async () => {
  const { store, seed, path } = await fixture();
  const base = await seed(put('a'));
  const empty = (await readFile(path, 'utf8')).replace('<!-- entry:a -->\na\n', '');
  await writeFile(path, empty);
  const result = await store.commit({ base, changes: [put('a')] });
  expect(result.conflicts).toEqual([]);
  expect(result.snapshot.entries).toEqual([]);
  expect(result.snapshot.tombstones.map(t => t.id)).toEqual(['a']);
  expect(await readFile(path, 'utf8')).toBe(empty);
});

it('retires human deletions even without watcher events and keeps unrelated edits on stale replay', async () => {
  const { root, seed, path } = await fixture();
  const base = await seed(put('a', 'same'), put('b', 'same'));
  const old = await readFile(path, 'utf8');
  await writeFile(path, old.replace('<!-- entry:a -->\nsame\n', ''));
  const input = { base, changes: [put('a', 'bot'), put('b', 'new')] };
  const result = await createBrainStore(root).commit(input);
  expect(result.conflicts).toEqual([{ id: 'a', reason: 'deleted' }]);
  expect(result.snapshot.entries).toEqual([{ id: 'b', markdown: 'new' }]);
  expect(result.snapshot.tombstones).toEqual([
    { id: 'a', revision: base.revision + 1, deletedAt: expect.any(Number) },
  ]);
  expect(await readFile(path, 'utf8')).not.toContain('entry:a');
  const before = await stat(path);
  expect(await createBrainStore(root).commit(input)).toEqual(result);
  expect((await stat(path)).ino).toBe(before.ino);
  expect(await createBrainStore(root).read(shared)).toEqual(result.snapshot);
});

it('preserves human edits on divergent updates, deletes and collisions, coalescing identical edits', async () => {
  const { store, seed, path } = await fixture();
  const base = await seed(put('a'), put('b'), put('c'), put('d'));
  await writeFile(path, (await readFile(path, 'utf8'))
    .replace('\na\n', '\nhuman\n').replace('\nb\n', '\nhuman\n')
    .replace('\nc\n', '\nidentical\n').replace('\nd\n', '\nhuman\n') + '<!-- entry:e -->\nnew\n');
  const result = await store.commit({ base, changes: [
    put('a', 'bot'), del('b'), put('c', 'identical'), put('d'), put('e'), put('f'), put('f', 'last'),
  ] });
  expect(result.conflicts).toEqual(['a', 'b', 'e'].map(id => ({ id, reason: 'concurrent_edit' })));
  expect(result.snapshot.entries.map(e => e.markdown)).toEqual([
    'human', 'human', 'identical', 'human', 'new', 'last',
  ]);
  expect(result.snapshot.tombstones).toEqual([]);
});

it('retains over 256 deletions even when the base predates the entire add/delete cycle', async () => {
  const { store, path, root } = await fixture();
  const base = await store.read(shared);
  const ids = Array.from({ length: 300 }, (_, i) => 'id' + i);
  const live = (await store.commit({ base, changes: ids.map(id => put(id)) })).snapshot;
  const text = await readFile(path, 'utf8');
  const empty = text.slice(0, text.indexOf('<!--'));
  await writeFile(path, empty);
  const retired = await createBrainStore(root).read(shared);
  expect(retired.tombstones.map(t => t.id)).toEqual(ids);
  expect(retired.revision).toBeGreaterThan(live.revision);
  expect(await readFile(path, 'utf8')).toBe(empty);
  const restarted = createBrainStore(root);
  const result = await restarted.commit({ base, changes: [put('id0'), put('new')] });
  expect(result.conflicts).toEqual([{ id: 'id0', reason: 'deleted' }]);
  expect(result.snapshot.entries).toEqual([{ id: 'new', markdown: 'new' }]);
  expect(result.snapshot.tombstones).toEqual(retired.tombstones);
  expect(await createBrainStore(root).read(shared)).toEqual(result.snapshot);
});

it('does not accept stripped tombstones or reused IDs after a restart', async () => {
  const { store, path, seed, root } = await fixture();
  const base = await seed(put('a'));
  const original = await readFile(path, 'utf8');
  const result = await store.commit({ base, changes: [del('a')] });
  await writeFile(path, original.slice(0, original.indexOf('<!--')));
  const restarted = createBrainStore(root);
  const restored = await restarted.read(shared);
  expect(restored.tombstones).toEqual(result.snapshot.tombstones);
  expect(restored.revision).toBeGreaterThan(result.snapshot.revision);
  expect((await restarted.commit({ base: restored, changes: [put('a')] })).conflicts)
    .toEqual([{ id: 'a', reason: 'deleted' }]);
  await writeFile(path, original);
  await expect(restarted.read(shared)).rejects.toThrow();
  expect(await readFile(path, 'utf8')).toBe(original);
});

it('distinguishes a deleted document from first use and allows only fresh creation with new IDs', async () => {
  const { root, seed, path } = await fixture();
  const base = await seed(put('a'), put('b'));
  await unlink(path);
  const restarted = createBrainStore(root);
  const { snapshot, conflicts } = await restarted.commit({ base, changes: [put('a', 'bot'), put('c')] });
  expect(conflicts).toEqual(['a', 'c'].map(id => ({ id, reason: 'deleted' })));
  expect(snapshot.tombstones.map(t => t.id)).toEqual(['a', 'b']);
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await createBrainStore(root).read(shared)).toEqual(snapshot);
  const fresh = await restarted.commit({ base: snapshot, changes: [put('a'), put('c')] });
  expect(fresh.snapshot.entries).toEqual([{ id: 'c', markdown: 'c' }]);
  expect(fresh.conflicts).toEqual([{ id: 'a', reason: 'deleted' }]);
});

it('serializes competing store instances without dropping distinct IDs', async () => {
  const { store, root } = await fixture();
  const base = await store.read(shared);
  const ids = Array.from({ length: 12 }, (_, i) => 'bot' + i);
  await Promise.all(ids.map(id => createBrainStore(root).commit({ base, changes: [put(id)] })));
  const current = await store.read(shared);
  expect(current.entries.map(e => e.id)).toEqual(ids);
  const [first, second] = await Promise.all(['one', 'two'].map(value =>
    store.commit({ base: current, changes: [put('bot0', value)] })));
  expect(second?.conflicts).toEqual([{ id: 'bot0', reason: 'concurrent_edit' }]);
  expect(second?.snapshot).toEqual(first?.snapshot);
});
