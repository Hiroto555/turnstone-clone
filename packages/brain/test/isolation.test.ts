import { link, readFile, rename, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createBrainStore, type BrainScope } from '../src/index.js';
import { bot, del, fixture, put, shared } from './fixtures.js';

it('isolates identical IDs and tombstones across shared and private files, capturing inputs at call time', async () => {
  const { root, store } = await fixture();
  const a = { kind: 'bot' as const, botId: 'a' };
  const b = bot('b');
  const readA = store.read(a);
  a.botId = 'b';
  const [privateA, privateB, common] = await Promise.all([readA, store.read(b), store.read(shared)]);
  const change = { op: 'put' as const, entry: { id: 'id', markdown: 'A' } };
  const writeA = store.commit({ base: privateA, changes: [change] });
  change.entry.markdown = 'B';
  const [saved] = await Promise.all([
    writeA,
    store.commit({ base: privateB, changes: [put('id', 'B')] }),
    store.commit({ base: common, changes: [put('id', 'S')] }),
  ]);
  expect(await readFile(join(root, 'brain/bots/a.md'), 'utf8')).toContain('\nA\n');
  await store.commit({ base: saved.snapshot, changes: [del('id')] });
  const restricted = createBrainStore(root, { botId: 'b' });
  expect((await restricted.read(b)).entries).toEqual([{ id: 'id', markdown: 'B' }]);
  expect((await restricted.read(shared)).entries).toEqual([{ id: 'id', markdown: 'S' }]);
  await expect(restricted.read(bot('a'))).rejects.toThrow();
  await expect(restricted.commit({ base: saved.snapshot, changes: [put('x')] })).rejects.toThrow();
  expect(() => restricted.watch(bot('a'), vi.fn())).toThrow();
});

it('rejects traversal, path-bearing scopes and extra routing fields at every public boundary', async () => {
  const { store } = await fixture();
  const base = await store.read(shared);
  const scopes = [
    ...['bot/one\\two', 'café', 'cafe\u0301', 'Ａ'].map(bot),
    ...['', '..', '../shared', '/tmp', 'a/b', 'a\\b', 'a\0', '%2e%2e', 'x'.repeat(129)].map(bot),
    { kind: 'shared', botId: 'a' } as BrainScope,
  ];
  for (const scope of scopes) {
    await expect(store.read(scope)).rejects.toThrow();
    await expect(store.commit({ base: { ...base, scope }, changes: [put('a')] })).rejects.toThrow();
    expect(() => store.watch(scope, vi.fn())).toThrow();
  }
});

it('rejects symlinked directories even when they point inside the profile', async () => {
  const { store, root, seed } = await fixture();
  const base = await seed(put('a'));
  const brain = join(root, 'brain');
  await symlink(brain, join(brain, 'bots'));
  await expect(store.read(bot('shared'))).rejects.toThrow();
  await rename(brain, join(root, 'moved'));
  await symlink(join(root, 'moved'), brain);
  await expect(store.read(shared)).rejects.toThrow();
  await expect(store.commit({ base, changes: [put('x')] })).rejects.toThrow();
  expect(() => createBrainStore(brain)).toThrow();
});

it.each(['shared.md', '.shared.md.state.json', '.shared.md.previous'])(
  'does not follow symlinks through %s', async name => {
    const { root, seed, store } = await fixture();
    const base = await seed(put('a'));
    const target = join(root, 'brain', name);
    const outside = join(root, 'outside');
    if (name !== '.shared.md.previous') await unlink(target);
    await writeFile(outside, 'unrelated');
    await symlink(outside, target);
    await expect(store.commit({ base, changes: [put('x')] })).rejects.toThrow();
    expect(await readFile(outside, 'utf8')).toBe('unrelated');
  },
);

it('refuses hard links, redirected frontmatter and corrupt local history', async () => {
  const { store, path, root, seed } = await fixture();
  const base = await seed(put('a'));
  const alias = join(root, 'alias');
  await link(path, alias);
  await expect(store.read(shared)).rejects.toThrow();
  await unlink(alias);
  const original = await readFile(path, 'utf8');
  await writeFile(path, original.replace('kind: shared', 'kind: bot\n  botId: a'));
  await expect(store.commit({ base, changes: [put('a', 'x')] })).rejects.toThrow();
  await writeFile(path, original);
  await writeFile(join(root, 'brain/.shared.md.state.json'), '{}');
  await expect(store.commit({ base, changes: [del('a')] })).rejects.toThrow();
  expect(await readFile(path, 'utf8')).toBe(original);
});
