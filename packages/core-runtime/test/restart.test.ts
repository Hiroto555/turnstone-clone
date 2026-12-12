import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { beforeAll, expect, it, onTestFinished } from 'vitest';
import { readSchema, RuntimeStore } from '../src/index.js';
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

it.each([1, 2])('opens an existing v%i routine profile from concurrent Core processes', async version => {
  const dataDir = profile();
  const path = join(dataDir, 'runtime.sqlite');
  const db = database(dataDir);
  if (version === 1) db.exec(readSchema());
  else {
    new RuntimeStore(path).close();
    db.exec('DROP TABLE routine_scans');
  }
  db.exec(`INSERT INTO bots VALUES ('p','P','','mock','test',0), ('b','B','','mock','test',0);
    INSERT INTO threads VALUES ('t','p',0);
    INSERT INTO routines VALUES ('r','t','b','org/repo',60000,1,60000,123);
    INSERT INTO runs VALUES ('old','t','p',NULL,'old','succeeded',1,0,'done',NULL,0,0);
    INSERT INTO routine_items VALUES ('r',42,'old')`);
  const routine = { id: 'r', threadId: 't', childBotId: 'b', repository: 'org/repo',
    intervalMs: 60_000, enabled: true, nextRunAt: 60_000, lastSuccessAt: 123 };
  const processes = await Promise.all([launch({ dataDir }, true), launch({ dataDir }, true)]);
  for (const proc of processes) {
    expect(await proc.call('listRoutines', {})).toEqual([routine]);
    proc.child.send({ type: 'stop' });
    expect(await proc.exit).toEqual([0, null]);
  }
  const store = new RuntimeStore(path);
  onTestFinished(() => store.close());
  expect(store.routines.due(60_000)).toEqual([{ ...routine, generation: 0 }]);
  const scan = store.routines.claim({ ...routine, generation: 0 }, 120_000);
  expect(scan).toEqual({ ...routine, nextRunAt: 120_000, generation: 1 });
  if (!scan) throw new Error('claim failed');
  expect(store.routines.enqueue(scan, 42, 'duplicate')).toBe(false);
  expect(store.routines.enqueue(scan, 43, 'new')).toBe(true);
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
}, 15_000);

it.each(['root', 'child'])('quarantines a %s after three SIGKILLs without suppressing healthy work', async kind => {
  const dataDir = profile();
  const store = new RuntimeStore(join(dataDir, 'runtime.sqlite'));
  const { threadId, input, step } = seed(store);
  const rootId = store.startRun('poison', input).id;
  const poison = kind === 'root' ? rootId : store.delegate(store.claim('parent')!, step).id;
  const healthy = store.startRun('healthy', { threadId, prompt: 'healthy' }).id;
  store.close();
  const db = database(dataDir);
  const init = { dataDir, rootId: poison };
  for (let attempt = 1; attempt <= 3; attempt++) {
    const proc = await launch({ ...init, boundary: 'poison' });
    expect(await proc.exit).toEqual([null, 'SIGKILL']);
    expect(db.prepare('SELECT status,attempt FROM runs WHERE id=?').get(poison))
      .toEqual({ status: 'running', attempt });
    expect(db.prepare('SELECT count(*) n FROM crash_recoveries WHERE run_id=?').get(poison))
      .toEqual({ n: attempt - 1 });
  }
  for (let boot = 0; boot < 2; boot++) {
    const proc = await launch(init);
    await expect.poll(async () => (await proc.call('getRun', { runId: poison })).status).toBe('failed');
    const view = await proc.call('getThread', { threadId });
    expect(view.runs.find(r => r.id === poison)).toMatchObject({
      status: 'failed', attempt: 3, errorCode: 'poison_pill_quarantined',
    });
    expect(view.runs.find(r => r.id === healthy)).toMatchObject({ status: 'succeeded', attempt: 1 });
    expect(view.messages.filter(m => m.role === 'assistant')).toMatchObject([{ runId: healthy, content: 'healthy' }]);
    if (kind === 'child') {
      expect(view.runs[0]).toMatchObject({ id: rootId, status: 'failed', errorCode: 'child_failed' });
      expect(view.delegations[0]?.resolvedAt).toEqual(expect.any(Number));
      expect(db.prepare("SELECT count(*) n FROM events WHERE type='delegation.resolved'").get()).toEqual({ n: 1 });
    }
    proc.child.send({ type: 'stop' });
    expect(await proc.exit).toEqual([0, null]);
  }
  expect(db.prepare('SELECT attempt,manual_resume_eligible FROM crash_recoveries ORDER BY attempt').all())
    .toEqual([1, 2, 3].map(attempt => ({ attempt, manual_resume_eligible: Number(attempt === 3) })));
  expect(db.prepare('SELECT * FROM leases').all()).toEqual([]);
}, 20_000);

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
