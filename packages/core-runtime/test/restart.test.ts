import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { beforeAll, expect, it, onTestFinished } from 'vitest';
import { RuntimeStore } from '../src/index.js';
import { client, database, profile, seed, token } from './fixtures.js';

const pkg = fileURLToPath(new URL('../', import.meta.url));
let build: string;

beforeAll(() => {
  build = mkdtempSync(join(pkg, '.test-build-'));
  execFileSync(process.execPath, [createRequire(import.meta.url).resolve('typescript/bin/tsc'),
    '-p', 'tsconfig.build.json', '--outDir', build], { cwd: pkg });
  return () => rmSync(build, { recursive: true, force: true });
}, 30_000);

async function launch(init: object, main = false) {
  const child = fork(main ? join(build, 'main.js') : join(pkg, 'test/harness.mjs'),
    [pathToFileURL(join(build, 'index.js')).href], { execArgv: [], silent: true });
  const exit = once(child, 'exit');
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
  });
  child.send({ type: 'start', token, ...init });
  const [ready] = await Promise.race([once(child, 'message'), exit]);
  expect(ready).toMatchObject({ type: 'ready', port: expect.any(Number) });
  return { child, exit, ...client(ready.port) };
}

it('boots and shuts down the compiled private IPC entry without credentials in argv', async () => {
  const proc = await launch({ dataDir: profile() }, true);
  expect(proc.child.spawnargs.join(' ')).not.toContain(token);
  expect(await proc.call('health', {})).toEqual({ ok: true });
  proc.child.send({ type: 'stop' });
  expect(await proc.exit).toEqual([0, null]);
});

it.each(['delegation', 'claim', 'child', 'final'])(
  'recovers after real SIGKILL at %s commit without new input or duplicate delivery',
  async boundary => {
    const dataDir = profile();
    const path = join(dataDir, 'runtime.sqlite');
    const store = new RuntimeStore(path);
    const { input, step, threadId } = seed(store);
    const rootId = store.startRun('key', input).id;
    const prefix = store.events(threadId);
    const cursor = prefix.at(-1)!.id;
    store.close();

    const init = { dataDir, rootId, step };
    const before = await launch({ ...init, boundary });
    expect(await before.exit).toEqual([null, 'SIGKILL']);
    const db = database(dataDir);
    expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
    const stopped = db.prepare('SELECT id,status FROM runs ORDER BY rowid').all();
    expect(stopped).toHaveLength(2);
    expect(stopped[0]!.status).toBe(boundary === 'final' ? 'succeeded' : 'waiting_for_child');
    expect(stopped[1]!.status).toBe(boundary === 'delegation' ? 'queued' : boundary === 'claim' ? 'running' : 'succeeded');
    expect(db.prepare('SELECT resolved_at IS NULL AS pending FROM delegations').get())
      .toEqual({ pending: Number(boundary !== 'final') });

    const after = await launch(init);
    const sub = await after.stream(threadId, cursor);
    await expect.poll(async () => (await after.call('getRun', { runId: rootId })).status,
      { timeout: 5000 }).toBe('succeeded');
    const view = await after.call('getThread', { threadId });
    expect(view.runs).toHaveLength(2);
    expect(view.runs[1]).toMatchObject({ id: stopped[1]!.id, status: 'succeeded', attempt: boundary === 'claim' ? 2 : 1 });
    expect(view.delegations).toHaveLength(1);
    expect(view.delegations[0]!.resolvedAt).not.toBeNull();
    expect(view.messages.map(m => m.role)).toEqual(['user', 'assistant']);
    expect(db.prepare('SELECT count(*) AS n FROM leases').get()).toEqual({ n: 0 });
    expect((await after.call('startRun', input, 'key')).id).toBe(rootId);
    expect(await after.call('getThread', { threadId })).toEqual(view);
    const rows = db.prepare('SELECT id FROM events WHERE thread_id=? ORDER BY id').all(threadId);
    const events = [...prefix, ...await sub.take(rows.length - prefix.length)];
    await sub.reader.cancel();
    expect(events.map(e => e.id)).toEqual(rows.map(row => row.id));
    expect(events.filter(e => e.type === 'message.created' && e.message.role === 'assistant')).toHaveLength(1);
    expect(events.filter(e => e.type === 'delegation.resolved')).toHaveLength(1);
    expect(events.filter(e => e.type === 'run.status' && e.status === 'failed')).toEqual([]);
    after.child.send({ type: 'stop' });
    expect(await after.exit).toEqual([0, null]);
  }, 12_000,
);
