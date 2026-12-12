import { readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { atomicWrite, createBrainStore, type BrainScope } from '@turnstone/brain';
import { RuntimeStore } from '@turnstone/core-runtime';
import type { ApiInput, BrainResult } from '@turnstone/shared';
import { expect, onTestFinished, test, vi } from 'vitest';
import { brainContracts, publicationContracts } from './brain.contract.js';
import type { BrainTarget } from './brain.js';
import { killAt, profile } from './harness.js';

function connectBrain(dir: string): BrainTarget {
  const path = (scope: BrainScope) => join(dir, 'brain',
    scope.kind === 'shared' ? 'shared.md' : 'bots/' + scope.botId + '.md');
  const writes = new Map<string, number>();
  const open = () => createBrainStore(dir, {
    onPublication(scope, phase) {
      const file = path(scope);
      if (phase === 'published') writes.set(file, (writes.get(file) ?? 0) + 1);
    },
  });
  const store = open();
  const reads = vi.spyOn(store, 'read');
  const watch = store.watch.bind(store);
  vi.spyOn(store, 'watch').mockImplementation((scope, listener) => {
    const stop = watch(scope, listener);
    onTestFinished(stop);
    return stop;
  });
  return {
    store,
    async restart() { return open(); },
    async edit(scope, entries) {
      const file = path(scope);
      const { atime, mtime } = statSync(file);
      const header = readFileSync(file, 'utf8').split('\n---\n')[0]!;
      const body = entries.map(e => '<!-- entry:' + e.id + ' -->\n' + e.markdown + '\n').join('');
      writeFileSync(file, header + '\n---\n' + body);
      utimesSync(file, atime, mtime);
    },
    async notify(scope) {
      const file = path(scope);
      const { atime, mtime } = statSync(file);
      const before = reads.mock.calls.length;
      utimesSync(file, atime, mtime);
      // Wait for a real watcher read; calling store.read here would bypass the watcher.
      await vi.waitFor(() => expect(reads.mock.calls.length).toBeGreaterThan(before), { interval: 5 });
      await reads.mock.results[before]!.value;
    },
    writes: scope => writes.get(path(scope)) ?? 0,
    crash: (scope, entries, point) =>
      killAt(new URL('./brain-child.ts', import.meta.url), { dir, scope, entries }, point),
  };
}

brainContracts(connectBrain);
publicationContracts(async (file, text, trace, write) => {
  const { open } = fs;
  const spy = vi.spyOn(fs, 'open').mockImplementation(async (name, flags, mode) => {
    const handle = await open(name, flags, mode);
    if (flags === 'wx') {
      handle.write = (async (buffer: Buffer, offset: number, length: number) => ({
        bytesWritten: write(handle.fd, buffer, offset, length), buffer,
      })) as FileHandle['write'];
    }
    return handle;
  });
  try {
    await atomicWrite(file, text, undefined, trace);
  } finally {
    spy.mockRestore();
  }
});

test('a bot-bound view cannot open another private file', async () => {
  const store = createBrainStore(profile(), { botId: 'a' });
  await expect(store.read({ kind: 'bot', botId: 'b' })).rejects.toThrow('Private Brain scope denied');
});

test('a stale summary cannot undo a different key’s deletion across a crash before Core commit', async () => {
  const dir = profile();
  const path = join(dir, 'runtime.sqlite');
  const core = new RuntimeStore(path);
  const brain = createBrainStore(dir);
  const shared = { kind: 'shared' } as const;
  const note = { id: 'summary', markdown: 'independent addition' };
  const other = { id: 'other', markdown: 'private progress' };
  const bot = core.createBot('bot', { name: 'bot', model: 'model', provider: 'mock', instructions: '' });
  const scope = { kind: 'bot', botId: bot.id } as const;
  const ledger = new DatabaseSync(path, { readOnly: true });
  onTestFinished(() => ledger.close());
  const recorded = () => ledger.prepare("SELECT scope FROM idempotency_keys WHERE key='summary'").all();
  let summary: ApiInput<'commitBrain'>;
  try {
    await core.commitBrain(brain, 'seed', {
      base: await core.readBrain(brain, shared),
      changes: [{ op: 'put', entry: { id: 'x', markdown: 'original' } }],
    });
    summary = {
      base: await core.readBrain(brain, shared),
      changes: [{ op: 'put', entry: { id: 'x', markdown: 'stale rewrite' } }, { op: 'put', entry: note }],
    };
    await killAt(new URL('./brain-commit-child.ts', import.meta.url), { dir, summary }, 'summary-published', async () => {
      expect(recorded()).toEqual([{ scope: 'brainIntent' }]);
      const text = readFileSync(join(dir, 'brain/shared.md'), 'utf8');
      expect(text).not.toContain('<!-- entry:x -->');
      expect(text).toContain(note.markdown);
      const result = await core.commitBrain(brain, 'private', {
        base: await core.readBrain(brain, scope), changes: [{ op: 'put', entry: other }],
      });
      expect(result.snapshot.entries).toEqual([other]);
    });
  } finally {
    core.close();
  }

  let recovered: BrainResult | undefined;
  for (let boot = 0; boot < 2; boot++) {
    const runtime = new RuntimeStore(path);
    const published = vi.fn();
    const restarted = createBrainStore(dir, { onPublication: published });
    try {
      const result = await runtime.commitBrain(restarted, 'summary', summary);
      expect(result.conflicts).toEqual([{ id: 'x', reason: 'deleted' }]);
      expect(result.snapshot.entries).toEqual([note]);
      expect(result.snapshot.tombstones.map(t => t.id)).toEqual(['x']);
      expect(result.snapshot.revision).toBe(summary.base.revision + 2);
      if (recovered) expect(result).toEqual(recovered);
      recovered = result;
      expect(await runtime.readBrain(restarted, shared)).toEqual(result.snapshot);
      expect((await runtime.readBrain(restarted, scope)).entries).toEqual([other]);
      expect(recorded()).toEqual([{ scope: 'commitBrain' }]);
      expect(published).not.toHaveBeenCalled();
    } finally {
      runtime.close();
    }
  }
});
