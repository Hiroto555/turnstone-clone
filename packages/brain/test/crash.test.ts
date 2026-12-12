import { spawnSync } from 'node:child_process';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { createBrainStore } from '../src/index.js';
import { del, fixture, put, shared } from './fixtures.js';

function crash(root: string, when: 'before' | 'after') {
  const child = spawnSync(process.execPath, [
    '--experimental-strip-types', fileURLToPath(new URL('./crash-child.mjs', import.meta.url)), root, when,
  ], { timeout: 4000 });
  expect(child.signal, child.stderr.toString()).toBe('SIGKILL');
}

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
