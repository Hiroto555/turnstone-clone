import { readFileSync, readdirSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import type { BrainScope, BrainSnapshot } from '../../packages/shared/dist/index.js';
import type { BrainTarget } from './brain.js';
import type { Phase, Write } from './atomic.js';
import { profile } from './harness.js';

const shared = { kind: 'shared' } as const;
const entry = (id: string, markdown: string) => ({ id, markdown });
const put = (id: string, markdown: string) => ({ op: 'put' as const, entry: entry(id, markdown) });

export function publicationContracts(
  publish: (file: string, text: string, trace: (phase: Phase) => void, write: Write) => void | Promise<void>,
) {
  test('OpenMausBot #9419: short UTF-8 writes finish before publish, zero progress aborts', async () => {
    const dir = profile();
    const file = join(dir, 'shared.md');
    writeFileSync(file, 'old');
    const trace: Phase[] = [];
    const text = '東京[0]'.repeat(20);
    const partial: Write = (fd, bytes, offset, length) =>
      writeSync(fd, bytes, offset, Math.min(1 + offset % 7, length));
    await publish(file, text, phase => trace.push(phase), partial);
    expect(trace).toEqual(['written', 'synced', 'published', 'durable']);
    expect(readFileSync(file)).toEqual(Buffer.from(text));
    trace.length = 0;
    const stalled: Write = (fd, bytes, offset, length) => offset ? 0 : partial(fd, bytes, offset, length);
    await expect(async () => publish(file, 'new data', phase => trace.push(phase), stalled)).rejects.toThrow();
    expect(trace).toEqual([]);
    expect(readFileSync(file)).toEqual(Buffer.from(text));
    expect(readdirSync(dir)).toEqual(['shared.md']);
  });
}

export function brainContracts(open: (dir: string) => Promise<BrainTarget> | BrainTarget) {
  describe('Track 3 / Brain', () => {
    test('Orca #63880: missed deletion survives restart, unrelated edits and stale retry', async () => {
      const t = await open(profile());
      const { snapshot: base } = await t.store.commit({
        base: await t.store.read(shared), changes: [put('A', '火曜'), put('B', '火曜')],
      });
      await t.edit(shared, [entry('B', '火曜')]); // no watcher notification
      const store = await t.restart();
      const result = await store.commit({ base, changes: [put('B', '水曜')] });
      expect(result.conflicts).toEqual([]);
      expect(result.snapshot.entries).toEqual([entry('B', '水曜')]);
      const restarted = await t.restart();
      const stale = await restarted.commit({ base, changes: [put('A', '木曜'), put('B', '水曜')] });
      expect(stale.conflicts).toEqual([{ id: 'A', reason: 'deleted' }]);
      const current = await restarted.read(shared);
      expect(current.entries).toEqual([entry('B', '水曜')]);
      expect(current.tombstones.map(t => t.id)).toEqual(['A']);
      expect(current.digest).toBe(result.snapshot.digest);
    });

    test('tombstones outlive 256 other deletions, including IDs absent at base', async () => {
      const t = await open(profile());
      const base = await t.store.read(shared);
      const changes = Array.from({ length: 257 }, (_, i) => put('id' + i, 'same'));
      await t.store.commit({ base, changes });
      await t.edit(shared, []);
      const store = await t.restart();
      const result = await store.commit({ base, changes: [put('id0', 'same'), put('new', 'same')] });
      expect(result.conflicts).toEqual([{ id: 'id0', reason: 'deleted' }]);
      expect(result.snapshot.entries).toEqual([entry('new', 'same')]);
      expect(result.snapshot.tombstones).toHaveLength(257);
      expect(await (await t.restart()).read(shared)).toEqual(result.snapshot);
    });

    test('conflicting edit and delete keep human values; disjoint put survives', async () => {
      const t = await open(profile());
      const { snapshot: base } = await t.store.commit({
        base: await t.store.read(shared), changes: [put('a', 'A'), put('b', 'B')],
      });
      const human = [entry('a', 'AA'), entry('b', 'BB')];
      await t.edit(shared, human);
      const result = await t.store.commit({
        base, changes: [put('a', 'bot'), { op: 'delete', id: 'b' }, put('c', 'ok')],
      });
      expect(result.conflicts).toEqual([
        { id: 'a', reason: 'concurrent_edit' }, { id: 'b', reason: 'concurrent_edit' },
      ]);
      expect((await t.store.read(shared)).entries).toEqual([...human, entry('c', 'ok')]);
    });

    test.each(['written', 'synced', 'published', 'durable'] as const)(
      'Orca #10631: SIGKILL at %s preserves exactly the expected file version', async point => {
        const t = await open(profile());
        const { snapshot } = await t.store.commit({
          base: await t.store.read(shared), changes: [put('a', '旧版')],
        });
        const next = [entry('a', '新版[東京]'.repeat(128)), entry('b', 'end')];
        await t.crash(shared, next, point);
        const current = await (await t.restart()).read(shared);
        const published = point === 'published' || point === 'durable';
        expect(current.entries).toEqual(published ? next : snapshot.entries);
        expect(current.revision).toBe(snapshot.revision + Number(published));
        expect(current.tombstones).toEqual([]);
        expect(await (await t.restart()).read(shared)).toEqual(current);
      },
    );

    test('Orca #9506: suppress only latest hash, not immediate same-size edits or reverts', async () => {
      const t = await open(profile());
      const changes: BrainSnapshot[] = [];
      const stop = t.store.watch(shared, snapshot => changes.push(snapshot));
      const { snapshot } = await t.store.commit({
        base: await t.store.read(shared), changes: [put('id', 'X')],
      });
      for (let n = 0; n < 10; n++) await t.notify(shared);
      expect(changes).toEqual([]);
      for (const value of ['Y', 'X']) {
        await t.edit(shared, [entry('id', value)]);
        await t.notify(shared);
        await t.notify(shared);
      }
      stop();
      expect(changes.map(s => s.entries)).toEqual([[entry('id', 'Y')], snapshot.entries]);
      expect(changes[0]?.digest).not.toBe(snapshot.digest);
      expect(changes[1]?.digest).toBe(snapshot.digest);
      expect(t.writes(shared)).toBe(1);
    });

    test('same IDs in two private scopes and shared never alias, even on delete', async () => {
      const t = await open(profile());
      const a = { kind: 'bot', botId: 'a' } as const;
      const b = { kind: 'bot', botId: 'b' } as const;
      async function save(scope: BrainScope, value: string) {
        return t.store.commit({ base: await t.store.read(scope), changes: [put('id', value)] });
      }
      const [first] = await Promise.all([save(a, 'private-a'), save(b, 'private-b'), save(shared, 'all')]);
      await t.store.commit({ base: first.snapshot, changes: [{ op: 'delete', id: 'id' }] });
      const store = await t.restart();
      const values = await Promise.all([a, b, shared].map(scope => store.read(scope)));
      expect(values.map(v => v.entries)).toEqual([[], [entry('id', 'private-b')], [entry('id', 'all')]]);
      expect(values.map(v => v.tombstones.map(d => d.id))).toEqual([['id'], [], []]);
    });
  });
}
