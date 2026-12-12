import fs from 'node:fs';
import { readFile, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import type { BrainSnapshot } from '../src/index.js';
import { bot, fixture, put, shared } from './fixtures.js';

it('suppresses only the latest self hash, not fast same-size edits or a later return to that hash', async () => {
  const { store, seed, path } = await fixture();
  const seen: BrainSnapshot[] = [];
  const stop = store.watch(shared, s => seen.push(s));
  try {
    const base = await seed(put('a', 'one'));
    const original = await readFile(path, 'utf8');
    const { mtime } = await stat(path);
    await writeFile(path, original.replace('\none\n', '\ntwo\n'));
    await utimes(path, mtime, mtime);
    await vi.waitFor(() => expect(seen.map(s => s.entries[0]?.markdown)).toEqual(['two']));
    await writeFile(path + '.tmp', original);
    await rename(path + '.tmp', path);
    await vi.waitFor(() => expect(seen.map(s => s.digest)).toEqual([expect.any(String), base.digest]));
    const restored = await store.read(shared);
    expect(restored.revision).toBeGreaterThan(base.revision);
    for (let i = 0; i < 10; i++) await utimes(path, mtime, mtime);
    await store.commit({ base: restored, changes: [put('b')] });
    await store.read(shared);
    expect(seen).toHaveLength(2);
  } finally {
    stop();
  }
});

it('delivers external edits observed by a queued commit before publishing unrelated changes', async () => {
  const { store, seed, path } = await fixture();
  const base = await seed(put('a'), put('b'));
  const seen: BrainSnapshot[] = [];
  const stop = store.watch(shared, s => seen.push(s));
  try {
    await writeFile(path, (await readFile(path, 'utf8')).replace('\na\n', '\nhuman\n'));
    const result = await store.commit({ base, changes: [put('b', 'bot')] });
    expect(result.snapshot.entries.map(e => e.markdown)).toEqual(['human', 'bot']);
    expect(seen.map(s => s.entries.map(e => e.markdown))).toEqual([['human', 'b']]);
  } finally {
    stop();
  }
});

it('reports invalid content, recovers on repair, distinguishes unlink/add and stops subscriptions', async () => {
  const errors = vi.fn();
  const { store, seed, path } = await fixture({ onWatchError: errors });
  await seed(put('a'));
  const text = await readFile(path, 'utf8');
  const seen: BrainSnapshot[] = [];
  const other = vi.fn();
  const stop = store.watch(shared, s => seen.push(s));
  const stopOther = store.watch(bot('other'), other);
  try {
    await writeFile(path, 'invalid');
    await vi.waitFor(() => expect(errors).toHaveBeenCalled());
    expect(seen).toEqual([]);
    await unlink(path);
    await delay(20);
    await writeFile(path, text.replace('\na\n', '\nhuman\n'));
    await vi.waitFor(() => expect(seen[0]?.entries[0]?.markdown).toBe('human'));
    expect(seen[0]?.tombstones).toEqual([]);
    await unlink(path);
    await vi.waitFor(() => expect(seen[1]?.tombstones.map(t => t.id)).toEqual(['a']));
    stop();
    stop();
    await writeFile(path, text.replace('entry:a', 'entry:b'));
    await store.read(shared);
    expect(seen).toHaveLength(2);
    expect(other).not.toHaveBeenCalled();
  } finally {
    stop();
    stopOther();
  }
});

it('recovers missed events by rescanning and isolates listener errors and mutations', async () => {
  const errors = vi.fn();
  const { store, seed, path } = await fixture({ onWatchError: errors });
  await seed(put('a'));
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const reads = vi.spyOn(store, 'read');
  const unavailable = vi.spyOn(fs, 'watch').mockImplementation(() => { throw new Error('unavailable'); });
  const stopBad = store.watch(shared, snapshot => {
    snapshot.entries.length = 0;
    throw new Error('listener');
  });
  unavailable.mockRestore();
  const seen: BrainSnapshot[] = [];
  const stop = store.watch(shared, s => seen.push(s));
  try {
    // The second subscription queues a rescan only once the first scan finishes,
    // behind the first explicit read. Drain it before writeFile truncates the file.
    await store.read(shared);
    await store.read(shared);
    expect(reads.mock.settledResults.map(r => r.type)).not.toContain('incomplete');
    reads.mockClear();
    await writeFile(path, (await readFile(path, 'utf8')).replace('\na\n', '\nhuman\n'));
    expect(seen).toEqual([]);
    expect(errors).toHaveBeenCalledExactlyOnceWith(new Error('unavailable'));
    vi.advanceTimersByTime(1000);
    expect(reads).toHaveBeenCalledExactlyOnceWith(shared);
    await vi.waitFor(() => expect(seen[0]?.entries[0]?.markdown).toBe('human'), { timeout: 3000 });
    expect(seen).toHaveLength(1);
    expect(errors).toHaveBeenCalledTimes(2);
    expect(errors).toHaveBeenLastCalledWith(new Error('listener'));
  } finally {
    stop();
    stopBad();
    reads.mockRestore();
    vi.useRealTimers();
  }
});
