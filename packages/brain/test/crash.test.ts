import { spawnSync } from 'node:child_process';
import { readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { createBrainStore, type BrainStore } from '../src/index.js';
import { del, fixture, put, shared } from './fixtures.js';

function crash(root: string, when: 'index' | 'before' | 'after', input?: Parameters<BrainStore['commit']>[0]) {
  const child = spawnSync(process.execPath, [
    '--experimental-strip-types', fileURLToPath(new URL('./crash-child.mjs', import.meta.url)), root, when,
  ], { timeout: 4000, input: input ? JSON.stringify(input) : '' });
  expect(child.signal, child.stderr.toString()).toBe('SIGKILL');
}

it.each(['index', 'before', 'after'] as const)(
  'keeps a manual deletion and applies an unrelated stale edit once across SIGKILL at %s', async when => {
    const { root, path, seed } = await fixture();
    const base = await seed(put('a', '火曜'), put('b', '火曜'));
    const input = { base, changes: [put('b', '水曜')] };
    const human = (await readFile(path, 'utf8')).replace('<!-- entry:a -->\n火曜\n', '');
    await writeFile(path, human);
    crash(root, when, input);

    const interrupted = await readFile(path, 'utf8');
    expect(interrupted).not.toContain('entry:a');
    if (when === 'after') expect(interrupted).toContain('<!-- entry:b -->\n水曜\n');
    else expect(interrupted).toBe(human);

    let publications = 0;
    const restart = () => createBrainStore(root, {
      onPublication(_, phase) { if (phase === 'published') publications++; },
    });
    const result = await restart().commit(input, 'key');
    expect(result.conflicts).toEqual([]);
    expect(result.snapshot.entries).toEqual([{ id: 'b', markdown: '水曜' }]);
    expect(result.snapshot.revision).toBe(base.revision + 2);
    expect(result.snapshot.tombstones).toEqual([
      { id: 'a', revision: base.revision + 1, deletedAt: expect.any(Number) },
    ]);
    const saved = await readFile(path, 'utf8');
    if (when === 'after') expect(saved).toBe(interrupted);
    expect(await restart().commit(input, 'key')).toEqual(result);
    const stale = await restart().commit({ base, changes: [put('a', '復活')] });
    expect(stale.conflicts).toEqual([{ id: 'a', reason: 'deleted' }]);
    expect(await restart().read(shared)).toEqual(result.snapshot);
    expect(await readFile(path, 'utf8')).toBe(saved);
    expect(publications).toBe(when === 'after' ? 0 : 1);
  },
);

it('re-merges when a human removes A while a pre-rename writer is down', async () => {
  const { root, seed, path } = await fixture();
  const base = await seed(put('a'), put('b'));
  const input = { base, changes: [put('b', 'new')] };
  crash(root, 'before', input);
  await writeFile(path, (await readFile(path, 'utf8')).replace('<!-- entry:a -->\na\n', ''));
  // A second crash before the recovery decision is durable must not erase the evidence.
  crash(root, 'index', input);
  const recovered = await createBrainStore(root).read(shared);
  expect(recovered.tombstones.map(t => t.id)).toEqual(['a']);
  expect(recovered.entries).toEqual([{ id: 'b', markdown: 'b' }]);
  expect((await readdir(dirname(path))).filter(name => name.endsWith('.tmp'))).toEqual([]);
  const result = await createBrainStore(root).commit(input, 'key');
  expect(result.conflicts).toEqual([]);
  expect(result.snapshot.entries).toEqual([{ id: 'b', markdown: 'new' }]);
  expect(result.snapshot.tombstones).toEqual(recovered.tombstones);
  expect(await createBrainStore(root).commit(input, 'key')).toEqual(result);
  expect(await createBrainStore(root).read(shared)).toEqual(result.snapshot);
});

it('rechecks same-entry conflicts instead of publishing the interrupted Markdown', async () => {
  const { root, seed, path } = await fixture();
  const base = await seed(put('a'), put('b'), put('c'));
  const input = { base, changes: [put('a', 'stale'), put('b', 'bot'), put('c', 'new')] };
  crash(root, 'before', input);
  const human = (await readFile(path, 'utf8'))
    .replace('<!-- entry:a -->\na\n', '').replace('\nb\n', '\nhuman\n');
  await writeFile(path, human);
  const result = await createBrainStore(root).commit(input, 'key');
  expect(result.conflicts).toEqual([{ id: 'a', reason: 'deleted' }, { id: 'b', reason: 'concurrent_edit' }]);
  expect(result.snapshot.entries).toEqual([{ id: 'b', markdown: 'human' }, { id: 'c', markdown: 'new' }]);
  expect(await createBrainStore(root).commit(input, 'key')).toEqual(result);
  expect(await createBrainStore(root).read(shared)).toEqual(result.snapshot);
});

it('does not treat a replacement temp with the same name and bytes as proof of non-publication', async () => {
  const { root, seed, path } = await fixture();
  const base = await seed(put('a'), put('b'));
  const input = { base, changes: [put('b', 'new')] };
  crash(root, 'before', input);
  const dir = dirname(path);
  const name = (await readdir(dir)).find(name => name.endsWith('.tmp'));
  if (!name) throw new Error('Missing interrupted write');
  const temp = join(dir, name);
  await rename(temp, temp + '.moved');
  await writeFile(temp, await readFile(temp + '.moved'));
  const human = (await readFile(path, 'utf8')).replace('<!-- entry:a -->\na\n', '');
  await writeFile(path, human);
  await expect(createBrainStore(root).commit(input, 'key')).rejects.toThrow(/Ambiguous/);
  expect(await readFile(path, 'utf8')).toBe(human);
});

it.each(['before', 'after'] as const)('recovers SIGKILL %s Markdown rename and replays once', async when => {
  const { root, seed } = await fixture();
  const base = await seed(put('a'), put('b'));
  crash(root, when);
  const next = createBrainStore(root);
  const recovered = await next.read(shared);
  if (when === 'before') expect(recovered).toEqual(base);
  else {
    expect(recovered.entries).toEqual([{ id: 'b', markdown: 'b' }]);
    expect(recovered.tombstones).toEqual([{ id: 'a', revision: 2, deletedAt: expect.any(Number) }]);
  }

  const input = { base, changes: [del('a')] };
  const deleted = await next.commit(input, 'key');
  expect(deleted.snapshot.revision).toBe(2);
  const edited = await next.commit({ base, changes: [put('a', 'stale'), put('b', 'live')] });
  expect(edited.conflicts).toEqual([{ id: 'a', reason: 'deleted' }]);
  expect(edited.snapshot.entries).toEqual([{ id: 'b', markdown: 'live' }]);
  const restarted = createBrainStore(root);
  expect(await restarted.commit(input, 'key')).toEqual(deleted);
  expect(await restarted.read(shared)).toEqual(edited.snapshot);
  await expect(restarted.commit({ base, changes: [del('b')] }, 'key')).rejects.toThrow(/reused/);
  await restarted.acknowledge(shared, 'key');
  await restarted.acknowledge(shared, 'key');
  expect((await restarted.commit(input, 'key')).snapshot).toEqual(edited.snapshot);
});

it('reclaims only its own interrupted writes on the next read', async () => {
  const { root, seed, path } = await fixture();
  const base = await seed(put('a'));
  const dir = dirname(path);
  const temps = async () => (await readdir(dir)).filter(name => name.endsWith('.tmp')).sort();
  const editor = join(dir, '.editor.tmp');
  await writeFile(editor, 'draft');
  crash(root, 'before');
  expect(await temps()).toHaveLength(2);
  expect(await createBrainStore(root).read(shared)).toEqual(base);
  expect(await temps()).toEqual(['.editor.tmp']);
  expect(await readFile(editor, 'utf8')).toBe('draft');
});

it('never overwrites a third version during ambiguous crash recovery', async () => {
  const { root, path, seed } = await fixture();
  const base = await seed(put('a'), put('b'));
  crash(root, 'after');
  const human = (await readFile(path, 'utf8')).replace('\nb\n', '\nhuman\n');
  await writeFile(path, human);
  const restarted = createBrainStore(root);
  await expect(restarted.commit({ base, changes: [del('a')] }, 'key')).rejects.toThrow(/Ambiguous/);
  expect(await readFile(path, 'utf8')).toBe(human);
  const snapshot = await createBrainStore(root).read(shared);
  expect(snapshot.entries).toEqual([{ id: 'b', markdown: 'human' }]);
  expect(snapshot.tombstones.map(t => t.id)).toEqual(['a']);
});
