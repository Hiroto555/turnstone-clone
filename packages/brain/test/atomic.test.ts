import fs, { type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { atomicWrite } from '../src/files.js';
import { createBrainStore } from '../src/index.js';
import { fixture, put, shared } from './fixtures.js';

afterEach(() => vi.restoreAllMocks());

const { open, rename } = fs;

it.each([1, 7, 101])('publishes all UTF-8 bytes with %i-byte writes and syncs in order', async limit => {
  const { store, path } = await fixture();
  await store.read(shared);
  const order: string[] = [];
  const data = '複数バイトの編集\n'.repeat(13);
  vi.spyOn(fs, 'open').mockImplementation(async (name, flags, mode) => {
    const file = await open(name, flags, mode);
    const isTemp = name !== dirname(path);
    if (isTemp) {
      expect(dirname(String(name))).toBe(dirname(path));
      expect(flags).toBe('wx');
      expect(mode).toBe(0o600);
      if (process.platform !== 'win32') expect((await file.stat()).mode & 0o077).toBe(0);
      const write = file.write.bind(file);
      file.write = ((buffer: Buffer, offset: number, length: number) =>
        write(buffer, offset, Math.min(limit, length))) as FileHandle['write'];
    }
    const sync = file.sync.bind(file);
    const close = file.close.bind(file);
    file.sync = async () => {
      order.push(isTemp ? 'file sync' : 'dir sync');
      await sync();
    };
    file.close = async () => {
      order.push(isTemp ? 'file close' : 'dir close');
      await close();
    };
    return file;
  });
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    order.push('rename');
    await rename(from, to);
  });
  await atomicWrite(path, data, async () => {
    order.push('digest check');
    return true;
  });
  expect(order).toEqual(['file sync', 'file close', 'digest check', 'rename', 'dir sync', 'dir close']);
  expect(await fs.readFile(path)).toEqual(Buffer.from(data));
});

it.each(['zero progress', 'file sync', 'rename', 'dir sync'])(
  'handles %s failure without leaking temp files or reporting success', async step => {
    const { seed, path } = await fixture();
    await seed(put('a'));
    const old = await fs.readFile(path, 'utf8');
    const fail = async (): Promise<never> => { throw new Error(step); };
    vi.spyOn(fs, 'open').mockImplementation(async (name, flags, mode) => {
      const file = await open(name, flags, mode);
      if (name === dirname(path)) {
        if (step === 'dir sync') file.sync = fail;
      } else {
        if (step === 'zero progress') {
          const write = file.write.bind(file);
          file.write = ((bytes: Buffer, offset: number) =>
            write(bytes, offset, offset === 0 ? 1 : 0)) as FileHandle['write'];
        }
        if (step === 'file sync') file.sync = fail;
      }
      return file;
    });
    if (step === 'rename') vi.spyOn(fs, 'rename').mockImplementation(fail);
    await expect(atomicWrite(path, 'new')).rejects.toThrow(
      step === 'zero progress' ? 'Brain write made no progress' : step,
    );
    expect(await fs.readFile(path, 'utf8')).toBe(step === 'dir sync' ? 'new' : old);
    expect((await fs.readdir(dirname(path))).filter(name => name.endsWith('.tmp'))).toEqual([]);
  },
);

it('re-merges when the editor saves between journal preparation and final digest check', async () => {
  const { store, seed, path } = await fixture();
  const base = await seed(put('a'), put('b'));
  const text = await fs.readFile(path, 'utf8');
  const human = text.replace('<!-- entry:a -->\na\n', '');
  let changed = false;
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    await rename(from, to);
    if (!changed && String(to).endsWith('.state.json')) {
      changed = true;
      await fs.writeFile(path, human);
    }
  });
  const result = await store.commit({ base, changes: [put('a', 'old'), put('b', 'bot')] });
  expect(result.conflicts).toEqual([{ id: 'a', reason: 'deleted' }]);
  expect(result.snapshot.entries).toEqual([{ id: 'b', markdown: 'bot' }]);
  expect(await store.read(shared)).toEqual(result.snapshot);
  expect((await fs.readdir(dirname(path))).filter(name => name.endsWith('.tmp'))).toEqual([]);
});

it('stops retrying on persistent external edits without replacing the original', async () => {
  const { store, seed, path } = await fixture();
  const base = await seed(put('a'));
  let edits = 0;
  vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    await rename(from, to);
    if (String(to).endsWith('.state.json') && JSON.parse(await fs.readFile(to, 'utf8')).pending) {
      edits++;
      await fs.appendFile(path, 'human\n');
    }
  });
  await expect(store.commit({ base, changes: [put('b')] })).rejects.toThrow(/repeatedly/);
  expect(edits).toBe(5);
  expect((await store.read(shared)).entries).toEqual([{ id: 'a', markdown: 'a\nhuman\nhuman\nhuman\nhuman\nhuman' }]);
});

it.each(['digest read', 'rename'])('can retry an unpublished entry after a failed %s', async step => {
  const { root, store, seed, path } = await fixture();
  const base = await seed(put('a'));
  const proposal = { base, changes: [put('b')] };
  const human = (await fs.readFile(path, 'utf8')).replace('\na\n', '\nhuman\n');
  const fault = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (step === 'rename' && to === path) {
      await fs.writeFile(path, human);
      throw new Error('rename failed');
    }
    await rename(from, to);
    if (step === 'digest read' && String(to).endsWith('.state.json') &&
        JSON.parse(await fs.readFile(to, 'utf8')).pending) {
      // Editor is partway through writing a multibyte character.
      await fs.writeFile(path, Buffer.from([0xe3, 0x81]));
    }
  });
  await expect(store.commit(proposal, 'key')).rejects.toThrow(step === 'rename' ? /rename failed/ : /utf-8/i);
  fault.mockRestore();
  const journal = join(dirname(path), '.shared.md.state.json');
  expect(JSON.parse(await fs.readFile(journal, 'utf8')).pending).toBeNull();
  expect((await fs.readdir(dirname(path))).filter(name => name.endsWith('.tmp'))).toEqual([]);
  if (step === 'digest read') await fs.writeFile(path, human);
  const result = await createBrainStore(root).commit(proposal, 'key');
  expect(result.conflicts).toEqual([]);
  expect(result.snapshot.tombstones).toEqual([]);
  expect(result.snapshot.entries).toEqual([{ id: 'a', markdown: 'human' }, { id: 'b', markdown: 'b' }]);
  expect(await store.commit(proposal, 'key')).toEqual(result);
});

it('keeps the original stage until the journal withdrawal is durable', async () => {
  const { store, seed, path } = await fixture();
  const base = await seed(put('a'));
  const proposal = { base, changes: [put('b')] };
  const dir = dirname(path);
  const journal = join(dir, '.shared.md.state.json');
  const fault = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    if (to !== journal) return rename(from, to);
    if (!JSON.parse(await fs.readFile(from, 'utf8')).pending) throw new Error('withdrawal failed');
    await rename(from, to);
    await fs.appendFile(path, 'human\n');
  });
  await expect(store.commit(proposal, 'key')).rejects.toThrow('withdrawal failed');
  fault.mockRestore();
  const { staged } = JSON.parse(await fs.readFile(journal, 'utf8')).pending;
  expect((await fs.stat(join(dir, staged.name))).ino).toBe(staged.ino);
  const result = await store.commit(proposal, 'key');
  expect(result.snapshot.entries).toEqual([{ id: 'a', markdown: 'a\nhuman' }, { id: 'b', markdown: 'b' }]);
  expect(result.snapshot.tombstones).toEqual([]);
  expect((await fs.readdir(dir)).filter(name => name.endsWith('.tmp'))).toEqual([]);
});

it('keeps recovery conservative when rename consumed the stage before reporting an error', async () => {
  const { store, seed, path } = await fixture();
  const base = await seed(put('a'));
  const proposal = { base, changes: [put('b')] };
  const human = (await fs.readFile(path, 'utf8')).replace('\na\n', '\nhuman\n');
  const fault = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
    await rename(from, to);
    if (to === path) {
      await fs.writeFile(path, human);
      throw new Error('lost result');
    }
  });
  await expect(store.commit(proposal, 'key')).rejects.toThrow('lost result');
  fault.mockRestore();
  await expect(store.commit(proposal, 'key')).rejects.toThrow(/Ambiguous/);
  expect((await store.read(shared)).tombstones.map(t => t.id)).toEqual(['b']);
  expect(await fs.readFile(path, 'utf8')).toBe(human);
});
