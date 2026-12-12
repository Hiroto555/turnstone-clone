import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { expect, it } from 'vitest';
import { fixture, put, shared } from './fixtures.js';

const header = '---\nversion: 1\nscope: { kind: shared } # note\nrevision: 8\ntombstones: []\n---\n';
const body = '<!-- entry:a -->\n日本語\n---\ntext\n\n<!-- entry:b -->\nb';

it('reads human YAML, hashes the original bytes and preserves comments and Markdown', async () => {
  const { store, path } = await fixture();
  await store.read(shared);
  const text = (header + body).replaceAll('\n', '\r\n');
  await writeFile(path, text);
  const base = await store.read(shared);
  expect(base.digest).toBe(createHash('sha256').update(text).digest('hex'));
  expect(base.entries).toEqual([
    { id: 'a', markdown: '日本語\r\n---\r\ntext\r\n' },
    { id: 'b', markdown: 'b' },
  ]);
  const { snapshot } = await store.commit({ base, changes: [put('b', ''), put('123', '🦊\n\n')] });
  expect(snapshot.entries.slice(1)).toEqual([
    { id: 'b', markdown: '' }, { id: '123', markdown: '🦊\n\n' },
  ]);
  expect(await store.read(shared)).toEqual(snapshot);
  expect(await readFile(path, 'utf8')).toContain('# note\r\n');
});

it('ignores reserved mapping keys without filtering ordinary entry IDs', async () => {
  const { store, path } = await fixture();
  await store.read(shared);
  const text = header.replace('version: 1', 'version: 1\n"__proto__": ignored')
    .replace('kind: shared', 'kind: shared, constructor: ignored')
    .replace('[]', '[{id: retired, revision: 1, deletedAt: 1, __proto__: ignored}]');
  await writeFile(path, text + body);
  const base = await store.read(shared);
  expect(base.scope).toStrictEqual(shared);
  expect(base.tombstones).toStrictEqual([{ id: 'retired', revision: 1, deletedAt: 1 }]);
  const { snapshot } = await store.commit({ base, changes: [put('constructor'), put('__proto__')] });
  expect(snapshot.entries.slice(-2).map(entry => entry.id)).toEqual(['constructor', '__proto__']);
  expect(await store.read(shared)).toEqual(snapshot);
});

it.each([
  ['empty file', ''],
  ['unmarked', header + 'lost marker\n'],
  ['bad ID', header + '<!-- entry:../a -->\n'],
  ['duplicate ID', header + body + '\n<!-- entry:a -->\n'],
  ['malformed marker', header + body + '\n<!-- entry: -->\n'],
  ['new version', header.replace('version: 1', 'version: 2')],
  ['unknown field', header.replace('version: 1', 'version: 1\nextra: value')],
  ['duplicate key', header.replace('version: 1', 'version: 1\nversion: 1')],
  ['bad scope', header.replace('kind: shared', 'kind: bot, botId: a')],
  ['tag', header.replace('version: 1', 'version: !!int 1')],
  ['unknown tag', header.replace('version: 1', 'version: !custom 1')],
  ['alias', header.replace('version: 1', 'version: &v 1').replace('revision: 8', 'revision: *v')],
  ['invalid YAML', header.replace('[]', '[')],
  ['future tombstone', header.replace('[]', '[{id: a, revision: 9, deletedAt: 1}]')],
  ['tombstoned ID', header.replace('[]', '[{id: a, revision: 8, deletedAt: 1}]') + body],
  ['invalid UTF-8', Buffer.from([0xff, 0xfe])],
])('leaves %s and last good history untouched', async (_, invalid) => {
  const { store, seed, path } = await fixture();
  const base = await seed(put('a'));
  const good = await readFile(path);
  await writeFile(path, invalid);
  await expect(store.read(shared)).rejects.toThrow();
  await expect(store.commit({ base, changes: [put('b')] })).rejects.toThrow();
  expect(await readFile(path)).toEqual(Buffer.from(invalid));
  await writeFile(path, good);
  expect(await store.read(shared)).toEqual(base);
});

it('refuses to publish Markdown that would inject another entry or lose bytes', async () => {
  const { store, seed } = await fixture();
  const base = await seed(put('a'));
  for (const markdown of ['a\n<!-- entry:b -->\nb', 'x\r', '\ud800']) {
    await expect(store.commit({ base, changes: [put('a', markdown)] })).rejects.toThrow();
  }
  expect(await store.read(shared)).toEqual(base);
});
