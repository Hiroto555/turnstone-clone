import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { expect, it, onTestFinished } from 'vitest';
import { RuntimeStore, StaleLease } from '../src/index.js';
import { bot, database, profile, seed } from './fixtures.js';

function setup() {
  const dir = profile();
  const path = join(dir, 'runtime.sqlite');
  const store = new RuntimeStore(path);
  const second = new RuntimeStore(path);
  onTestFinished(() => { store.close(); second.close(); });
  const db = database(dir);
  const data = seed(store);
  const root = store.startRun('run', data.input);
  return { ...data, store, second, root, db };
}

it('keeps the initiator after a failed review releases its reservation and after restart', () => {
  const path = join(profile(), 'runtime.sqlite');
  const store = new RuntimeStore(path);
  const { threadId, child, input } = seed(store);
  const watch = store.createRoutine('watch', {
    threadId, childBotId: child.id, repository: 'owner/repo', intervalMs: 60_000, enabled: true,
  });
  const routine = store.routines.claim(store.routines.due(watch.nextRunAt)[0]!, watch.nextRunAt + watch.intervalMs);
  if (!routine) throw new Error('claim failed');
  const manual = store.startRun('manual', input);
  store.complete(store.claim('writer', manual.id)!, 'manual answer');
  expect(store.routines.enqueue(routine, 1, input.prompt)).toBe(true);
  store.fail(store.claim('writer')!, 'invalid_response');
  expect(store.routines.has(routine, 1)).toBe(false);
  expect(store.routines.enqueue(routine, 1, input.prompt)).toBe(true);
  store.complete(store.claim('writer')!, '大'.repeat(90_000));
  const followUp = store.startRun('follow-up', input);
  const saved = store.getThread(threadId).messages;
  expect(saved.map(m => m.origin)).toEqual(['manual', 'manual', 'routine', 'routine', 'routine', 'manual']);
  expect(store.history(followUp)).toEqual(saved.slice(0, 2));
  store.close();
  const reopened = new RuntimeStore(path);
  onTestFinished(() => reopened.close());
  expect(reopened.getThread(threadId).messages).toEqual(saved);
  expect(reopened.events(threadId).flatMap(event => event.type === 'message.created' ? [event.message] : []))
    .toEqual(saved);
});

it('projects legacy initiators from positive evidence only without rewriting event payloads', () => {
  const { parent, child, threadId, store, db } = setup();
  const routine = store.createRoutine('watch', {
    threadId, childBotId: child.id, repository: 'owner/repo', intervalMs: 60_000, enabled: true,
  });
  const cursor = store.getThread(threadId).cursor;
  const content = 'Summarize only this pull request.';
  for (const id of ['one', 'two', 'three']) {
    db.prepare(`INSERT INTO runs(id,thread_id,bot_id,prompt,status,available_at,created_at,updated_at)
      VALUES (?,?,?,?,'queued',1,1,1)`).run(id, threadId, parent.id, content);
    const message = { id, threadId, runId: id, role: 'user', content, createdAt: 1 };
    db.prepare("INSERT INTO messages VALUES (?,?,?,'user',?,1)").run(id, threadId, id, content);
    db.prepare("INSERT INTO events(thread_id,run_id,type,payload,created_at) VALUES (?,?,'message.created',?,1)")
      .run(threadId, id, JSON.stringify({ message }));
  }
  db.prepare('INSERT INTO routine_items VALUES (?,42,?)').run(routine.id, 'one');
  db.prepare("INSERT INTO idempotency_keys VALUES ('startRun','legacy','hash',?,1)")
    .run(JSON.stringify(store.getRun('two')));
  const messages = store.getThread(threadId).messages.slice(-3);
  expect(messages.map(m => m.origin)).toEqual(['routine', 'manual', 'unknown']);
  expect(store.events(threadId, cursor).flatMap(e => e.type === 'message.created' ? [e.message] : []))
    .toEqual(messages);
  const payloads = db.prepare('SELECT payload FROM events WHERE id>?').all(cursor);
  expect(payloads).toHaveLength(3);
  expect(JSON.stringify(payloads)).not.toContain('origin');
});

it('rejects stale due rows and late results even when both scans have identical timestamps', () => {
  class Frozen extends RuntimeStore {
    protected override now() { return 1000; }
  }
  const path = join(profile(), 'runtime.sqlite');
  const store = new Frozen(path);
  const other = new Frozen(path);
  onTestFinished(() => other.close());
  const { threadId, child } = seed(store);
  const saved = store.createRoutine('create', {
    threadId, childBotId: child.id, repository: 'org/repo', enabled: true, intervalMs: 60_000,
  });
  const original = store.routines.due(1000)[0]!;
  const old = store.routines.claim(original, 61_000);
  if (!old) throw new Error('claim failed');
  store.close();
  const change = (key: string, enabled: boolean) =>
    other.setRoutineEnabled(key, { routineId: saved.id, enabled });
  change('stop', false);
  change('start', true);
  const reopened = new Frozen(path);
  onTestFinished(() => reopened.close());
  expect(reopened.listRoutines()).toEqual([saved]);
  expect(reopened.routines.claim(original, 61_000)).toBe(false);
  const due = reopened.routines.due(1000)[0]!;
  const fresh = other.routines.claim(due, 61_000);
  if (!fresh) throw new Error('reclaim failed');
  expect(fresh.generation).toBeGreaterThan(old.generation);
  expect(fresh.nextRunAt).toBe(old.nextRunAt);
  expect(reopened.routines.claim(due, 61_000)).toBe(false);
  expect(reopened.routines.enqueue(old, 42, 'stale')).toBe(false);
  reopened.routines.detailCursor.stopAfter(old, 42);
  expect(other.routines.detailCursor.read(fresh)).toBeUndefined();
  reopened.routines.success(old, 1000);
  reopened.routines.defer(old, 180_000);
  expect(other.getThread(threadId).runs).toEqual([]);
  expect(other.listRoutines()).toEqual([{ ...saved, nextRunAt: 61_000 }]);

  change('stop', false); // Idempotency replay, not a new toggle.
  change('still-on', true);
  expect(reopened.routines.enqueue(fresh, 42, 'fresh')).toBe(true);
  other.routines.defer(fresh, 120_000);
  expect(reopened.listRoutines()).toEqual([{ ...saved, nextRunAt: 120_000 }]);
  expect(reopened.routines.due(119_999)).toEqual([]);
  const next = reopened.routines.claim(reopened.routines.due(120_000)[0]!, 180_000);
  if (!next) throw new Error('retry failed');
  expect(next.generation).toBeGreaterThan(fresh.generation);
  other.routines.success(next, 120_000);
  reopened.routines.detailCursor.stopAfter(next, 43);
  expect(other.routines.detailCursor.read(next)).toBeUndefined();
  expect(reopened.routines.enqueue(next, 43, 'after success')).toBe(false);
  expect(reopened.listRoutines()).toEqual([{ ...saved, nextRunAt: 180_000, lastSuccessAt: 120_000 }]);
});

it('migrates the detail cursor independently and fences it per routine, not per repository', () => {
  const dir = profile();
  const path = join(dir, 'runtime.sqlite');
  const old = new RuntimeStore(path);
  const { threadId, child } = seed(old);
  const input = { threadId, childBotId: child.id, repository: 'org/repo', enabled: true, intervalMs: 60_000 };
  const first = old.createRoutine('first', input);
  const second = old.createRoutine('second', input);
  old.close();
  const db = database(dir);
  db.exec('DROP TABLE routine_detail_cursors');
  const store = new RuntimeStore(path);
  onTestFinished(() => store.close());
  expect(store.listRoutines()).toEqual([first, second]);
  const { due, claim, detailCursor, success } = store.routines;
  const at = second.nextRunAt;
  const [a, b] = due(at).map(row => claim(row, at + input.intervalMs));
  if (!a || !b) throw new Error('claim failed');
  detailCursor.stopAfter(a, 4);
  detailCursor.stopAfter(a, 5);
  success(a, at);
  expect(detailCursor.read(a)).toBe(4);
  expect(detailCursor.read(b)).toBeUndefined();
  expect(store.listRoutines()[0]?.lastSuccessAt).toBeNull();
  const next = claim(due(a.nextRunAt)[0]!, a.nextRunAt + input.intervalMs);
  if (!next) throw new Error('claim failed');
  expect(detailCursor.read(next)).toBe(4);
  success(next, a.nextRunAt);
  expect(detailCursor.read(next)).toBeUndefined();
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

it('never shortens an ambiguous pre-upgrade deadline when toggling, including after a clock rollback', () => {
  const dir = profile();
  const path = join(dir, 'runtime.sqlite');
  let now = 86_400_000;
  class Store extends RuntimeStore {
    protected override now() { return now; }
  }
  const old = new Store(path);
  const { threadId, child } = seed(old);
  const input = { threadId, childBotId: child.id, repository: 'org/repo', enabled: true, intervalMs: 60_000 };
  const saved = old.createRoutine('old', input);
  old.close();
  database(dir).exec('DROP TABLE github_cooldowns; DROP TABLE legacy_routine_deadlines');
  now = 0;
  const upgrade = new Store(path);
  expect(upgrade.listRoutines()).toEqual([saved]);
  upgrade.setRoutineEnabled('stop', { routineId: saved.id, enabled: false });
  upgrade.close();
  const reopened = new Store(path);
  onTestFinished(() => reopened.close());
  expect(reopened.setRoutineEnabled('resume', { routineId: saved.id, enabled: true })).toEqual(saved);
  expect(reopened.routines.due(86_399_999)).toEqual([]);
  expect(reopened.routines.due(86_400_000)).toMatchObject([{ id: saved.id }]);
  expect(reopened.createRoutine('new', input).nextRunAt).toBe(0);
});

it('stops sizing old messages once the history window is full', () => {
  let measured = 0;
  class MeteredStore extends RuntimeStore {
    measure() {
      this.db.function('octet_length', text => {
        measured++;
        return Buffer.byteLength(String(text));
      });
    }
  }
  const store = new MeteredStore(join(profile(), 'runtime.sqlite'));
  onTestFinished(() => store.close());
  const { input } = seed(store);
  for (let i = 0; i < 40; i++) {
    store.startRun('key-' + i, input);
    store.complete(store.claim('worker')!, 'answer');
  }
  const run = store.startRun('next', input);
  store.measure();
  expect(store.history(run)).toHaveLength(62);
  expect(measured).toBeLessThanOrEqual(62);
});

it('resumes with recent complete turns without truncating stored messages', () => {
  const { store, input } = setup();
  store.complete(store.claim('worker')!, 'first');
  for (let i = 0; i < 32; i++) {
    store.startRun('turn-' + i, { ...input, prompt: 'question-' + i });
    store.complete(store.claim('worker')!, 'reply-' + i);
  }
  const current = store.startRun('current', input);
  const history = store.history(current);
  expect(history).toHaveLength(62);
  expect(history.slice(0, 2).map(m => m.content)).toEqual(['question-1', 'reply-1']);
  expect(history.at(-1)?.content).toBe('reply-31');
  expect(store.getThread(input.threadId).messages).toHaveLength(67);
});

it('counts prior turns in UTF-8 bytes, stopping before an oversized pair', () => {
  const { store, input } = setup();
  store.complete(store.claim('worker')!, 'older');
  store.startRun('large', input);
  store.complete(store.claim('worker')!, '大'.repeat(90_000));
  store.startRun('short', input);
  store.complete(store.claim('worker')!, 'newer');
  const current = store.startRun('current', input);
  expect(store.history(current).map(m => m.content.slice(0, 16))).toEqual([input.prompt, 'newer']);
});

it('refuses newer or nonempty unversioned DBs without migrating them', () => {
  const dir = profile();
  const db = database(dir);
  db.exec('CREATE TABLE unexpected(id INTEGER)');
  for (const version of [0, 2]) {
    db.exec('PRAGMA user_version=' + version);
    expect(() => new RuntimeStore(join(dir, 'runtime.sqlite'))).toThrow('unsupported_schema');
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: version });
    expect(db.prepare('SELECT name FROM sqlite_schema').all()).toEqual([{ name: 'unexpected' }]);
  }
});

it('upgrades a v1 profile without charging legacy leases, clean exits or suspended owners', () => {
  const dir = profile();
  const path = join(dir, 'runtime.sqlite');
  const original = new RuntimeStore(path);
  const run = original.startRun('first', seed(original).input);
  original.claim('legacy');
  original.close();
  const db = database(dir);
  db.exec('DROP TABLE lease_processes; DROP TABLE crash_recoveries');
  const store = new RuntimeStore(path);
  onTestFinished(() => store.close());
  for (const state of ['legacy', 'paused', 'graceful']) {
    if (state !== 'legacy') {
      const owner = new RuntimeStore(path);
      expect(owner.claim(state)?.runId).toBe(run.id);
      if (state === 'paused') onTestFinished(() => owner.close());
      else {
        owner.close();
        expect(db.prepare('SELECT * FROM lease_processes').all()).toEqual([]);
      }
    }
    db.exec('UPDATE leases SET heartbeat_at=0, expires_at=1');
    expect(store.reconcile().recovered).toBe(1);
    expect(store.reconcile().recovered).toBe(0);
    expect(store.getRun(run.id).status).toBe('queued');
  }
  expect(db.prepare('SELECT * FROM crash_recoveries').all()).toEqual([]);
  expect(store.complete(store.claim('next')!, 'ok').status).toBe('succeeded');
});

it('counts each dead generation once in a sliding five-minute window and enforces backoff', () => {
  class Clock extends RuntimeStore {
    time = 1000;
    protected override now() { return this.time; }
  }
  const dir = profile();
  const store = new Clock(join(dir, 'runtime.sqlite'), 100);
  onTestFinished(() => store.close());
  const db = database(dir);
  const run = store.startRun('first', seed(store).input);
  const dead = spawnSync(process.execPath, ['-e', '']).pid;
  function crash(at: number, count: number) {
    const lease = store.claim('worker')!;
    db.prepare('UPDATE lease_processes SET generation=?,pid=?').run('generation-' + lease.attempt, dead);
    store.time = at;
    expect(store.reconcile().recovered).toBe(1);
    expect(store.reconcile().recovered).toBe(0);
    expect(db.prepare('SELECT count(*) n FROM crash_recoveries').get()).toEqual({ n: lease.attempt });
    if (count === 3) return;
    const due = at + 500 * 2 ** (count - 1);
    expect(store.getRun(run.id)).toMatchObject({ status: 'queued', availableAt: due });
    store.time = due - 1;
    expect(store.claim('early')).toBeUndefined();
    store.time = due;
  }
  crash(1100, 1);
  crash(200_000, 2);
  crash(302_000, 2);
  crash(304_000, 3);
  expect(store.getRun(run.id)).toMatchObject({ status: 'failed', errorCode: 'poison_pill_quarantined' });
  store.time += 600_000;
  expect(store.claim('late')).toBeUndefined();
});

const desktop = { mainPid: process.ppid };

it('rejects a late startup from a different parent without fencing the healthy replacement', () => {
  const path = join(profile(), 'runtime.sqlite');
  const current = new RuntimeStore(path, undefined, desktop);
  onTestFinished(() => current.close());
  const pending = current.startRun('pending', seed(current).input);
  expect(() => new RuntimeStore(path, undefined, { mainPid: process.pid })).toThrow('stale_parent');
  expect(current.claim('worker')).toMatchObject({ runId: pending.id, attempt: 1 });
});

it('fences a suspended desktop before its first post-expiry sweep and between recovery and claim', () => {
  let now = 1000;
  class Desktop extends RuntimeStore {
    protected override now() { return now; }
  }
  const dir = profile();
  const path = join(dir, 'runtime.sqlite');
  const old = new Desktop(path, undefined, desktop);
  const { input, step } = seed(old);
  old.startRun('parent', input);
  const child = old.delegate(old.claim('worker')!, step);
  const first = old.claim('worker')!;
  expect(first).toMatchObject({ runId: child.id, attempt: 1 });
  const current = new Desktop(path, undefined, desktop);
  onTestFinished(() => current.close());
  const db = database(dir);
  const owner = () => db.prepare('SELECT generation FROM lease_processes WHERE run_id=?').get(child.id);
  const original = owner();
  expect(original).toBeDefined();
  expect(() => old.check(first)).toThrow(StaleLease);
  expect(() => old.heartbeat(first)).toThrow(StaleLease);
  expect(() => old.complete(first, 'late')).toThrow(StaleLease);
  expect(() => old.retry(first, 100)).toThrow(StaleLease);
  const other = current.startRun('other', input);
  expect(old.claim('worker')).toBeUndefined();
  expect(current.complete(current.claim('worker')!, 'independent').id).toBe(other.id);
  expect(current.reconcile().recovered).toBe(0);
  expect(owner()).toEqual(original);

  now = first.expiresAt;
  expect(old.reconcile().recovered).toBe(0);
  expect(current.reconcile().recovered).toBe(1);
  expect(old.claim('worker', child.id)).toBeUndefined();
  const next = current.claim('worker')!;
  expect(next).toMatchObject({ runId: child.id, attempt: 2 });
  expect(() => old.retry(next)).toThrow(StaleLease);
  expect(owner()).not.toEqual(original);
  expect(owner()).toEqual(db.prepare('SELECT generation FROM desktop_owner').get());
  old.close();
  current.complete(next, 'review');
  expect(current.reconcile().consumed).toBe(1);
  expect(current.claim('worker')).toMatchObject({ runId: child.parentRunId, attempt: 2 });
  expect(db.prepare('SELECT * FROM crash_recoveries').all()).toEqual([]);
});

it.each(['expiry', 'shutdown'])('keeps late stream evidence when a retired desktop drains at %s', end => {
  let now = 1000;
  class Desktop extends RuntimeStore {
    protected override now() { return now; }
  }
  const path = join(profile(), 'runtime.sqlite');
  const old = new Desktop(path, undefined, desktop);
  onTestFinished(() => old.close());
  const { id: botId } = old.createBot('bot', { ...bot, provider: 'openai' });
  const { id: threadId } = old.createThread('thread', { botId });
  const run = old.startRun('run', { threadId, prompt: 'question' });
  const first = old.claim('worker')!;
  const current = new Desktop(path, undefined, desktop);
  onTestFinished(() => current.close());
  old.delta(first, '');
  if (end === 'shutdown') old.fail(first, 'cancelled');
  now = first.expiresAt;
  expect(() => old.delta(first, 'expired')).toThrow(StaleLease);
  current.reconcile();
  expect(current.getRun(run.id)).toMatchObject({
    attempt: 1, status: 'failed', errorCode: end === 'expiry' ? 'interrupted' : 'cancelled',
  });
  expect(current.claim('replacement')).toBeUndefined();
});

it('lets a retiring desktop release its own live lease without waiting for expiry', () => {
  const path = join(profile(), 'runtime.sqlite');
  const old = new RuntimeStore(path, undefined, desktop);
  onTestFinished(() => old.close());
  const run = old.startRun('release', seed(old).input);
  const first = old.claim('worker')!;
  const current = new RuntimeStore(path, undefined, desktop);
  onTestFinished(() => current.close());
  old.retry(first);
  expect(old.claim('worker')).toBeUndefined();
  expect(current.claim('worker')).toMatchObject({ runId: run.id, attempt: 2 });
});

it('prevents a retired desktop from claiming a scan or publishing a late scan result', () => {
  const path = join(profile(), 'runtime.sqlite');
  const old = new RuntimeStore(path, undefined, desktop);
  onTestFinished(() => old.close());
  const { threadId, child } = seed(old);
  const watch = old.createRoutine('watch', {
    threadId, childBotId: child.id, repository: 'owner/repo', intervalMs: 60_000, enabled: true,
  });
  const scan = old.routines.claim(old.routines.due(watch.nextRunAt)[0]!, watch.nextRunAt + watch.intervalMs);
  if (!scan) throw new Error('claim failed');
  const current = new RuntimeStore(path, undefined, desktop);
  expect(old.routines.enqueue(scan, 1, 'late')).toBe(false);
  old.routines.success(scan, scan.nextRunAt);
  expect(current.listRoutines()[0]?.lastSuccessAt).toBeNull();
  const due = current.routines.due(scan.nextRunAt)[0]!;
  const next = scan.nextRunAt + scan.intervalMs;
  expect(old.routines.claim(due, next)).toBe(false);
  expect(current.routines.claim(due, next)).toMatchObject({ generation: scan.generation + 1 });
  current.close();
  expect(old.routines.claim(old.routines.due(next)[0]!, next + scan.intervalMs)).toBe(false);
});

it('fences every write by generation, owner and expiry, even on reuse of a worker ID', () => {
  const { store, second, db, root, step, threadId } = setup();
  const first = store.claim('worker')!;
  expect(second.claim('worker')).toBeUndefined();
  expect(second.reconcile()).toEqual({ recovered: 0, consumed: 0 });
  expect(store.heartbeat(first).expiresAt).toBeGreaterThanOrEqual(first.expiresAt);
  expect(() => store.complete({ ...first, owner: 'other' }, 'late')).toThrow(StaleLease);
  db.exec('UPDATE leases SET heartbeat_at=0, expires_at=1');
  expect(() => store.heartbeat(first)).toThrow(StaleLease);
  expect(() => store.complete(first, 'expired')).toThrow(StaleLease);
  expect(second.reconcile().recovered).toBe(1);
  const current = second.claim('worker')!;
  expect(current.attempt).toBe(first.attempt + 1);
  const snapshot = second.getThread(threadId);
  for (const write of [
    () => store.delta(first, 'late'), () => store.heartbeat(first), () => store.complete(first, 'late'),
    () => store.fail(first, 'error'), () => store.delegate(first, step), () => store.retry(first),
  ]) expect(write).toThrow(StaleLease);
  expect(second.getThread(threadId)).toEqual(snapshot);
  expect(second.complete(current, 'ok').id).toBe(root.id);
  expect(() => store.complete(current, 'again')).toThrow(StaleLease);
  expect(store.getThread(threadId).messages.map(m => m.content)).toEqual([root.prompt, 'ok']);
  expect(() => db.exec("UPDATE events SET payload='{}'")).toThrow('append-only');
  expect(() => db.exec('DELETE FROM events')).toThrow('append-only');
});

it('keeps the parent waiting through a retry, another turn and an unconsumed terminal child', () => {
  const { store, second, db, root, step, input, threadId } = setup();
  const p = store.claim('parent')!;
  const child = store.delegate(p, step);
  const childLease = second.claim('child')!;
  expect(childLease.runId).toBe(child.id);
  expect(() => store.delegate(childLease, { ...step, childBotId: root.botId })).toThrow('conflict');
  const other = store.startRun('other', input);
  expect(store.complete(store.claim('other')!, 'independent').id).toBe(other.id);
  db.exec('DELETE FROM leases');
  expect(store.reconcile().recovered).toBe(1);
  expect(store.getRun(root.id).status).toBe('waiting_for_child');
  const retry = second.claim('child')!;
  expect(retry.runId).toBe(child.id);
  second.complete(retry, 'internal');
  expect(() => store.fail(p, 'no_reply')).toThrow(StaleLease);
  expect(store.getRun(root.id).status).toBe('waiting_for_child');
  expect(store.claim('parent')).toBeUndefined();
  expect(store.reconcile().consumed).toBe(1);
  expect(second.reconcile().consumed).toBe(0);
  const resumed = second.claim('parent')!;
  expect(() => store.complete(p, 'late')).toThrow(StaleLease);
  expect(second.delegate(resumed, step).id).toBe(child.id);
  expect(() => second.delegate(resumed, { ...step, prompt: 'changed' })).toThrow('conflict');
  second.complete(resumed, 'summary');
  expect(store.getThread(threadId).delegations).toHaveLength(1);
  expect(store.getThread(threadId).messages.map(m => m.content)).toEqual([input.prompt, input.prompt, 'independent', 'summary']);
  expect(store.events(threadId).filter(e => e.type === 'run.status' && e.status === 'failed')).toEqual([]);
});

it.each(['failed', 'cancelled'])('consumes definitive child status %s exactly once', status => {
  const { store, root, step } = setup();
  const child = store.delegate(store.claim('p')!, step);
  if (status === 'failed') store.fail(store.claim('c')!, 'auth_required');
  else store.cancelRun('cancel', { runId: child.id });
  expect(store.getRun(root.id).status).toBe('waiting_for_child');
  expect(store.reconcile().consumed).toBe(1);
  expect(store.reconcile().consumed).toBe(0);
  expect(store.getRun(root.id)).toMatchObject({ status: 'failed', errorCode: 'child_' + status });
});

it('cancels a whole tree atomically and rejects late descendants', () => {
  const { store, step, root, parent, threadId } = setup();
  store.delegate(store.claim('p')!, step);
  const third = store.createBot('third', { name: 'third', instructions: '', model: parent.model, provider: 'mock' });
  store.delegate(store.claim('c')!, { ...step, childBotId: third.id });
  const g = store.claim('grandchild')!;
  store.cancelRun('stop', { runId: root.id });
  store.cancelRun('again', { runId: root.id });
  expect(() => store.complete(g, 'too late')).toThrow(StaleLease);
  expect(store.reconcile().consumed).toBe(0);
  const view = store.getThread(threadId);
  expect(view.runs.map(r => r.status)).toEqual(['cancelled', 'cancelled', 'cancelled']);
  expect(view.delegations.every(d => d.resolvedAt !== null)).toBe(true);
  expect(store.events(threadId).filter(e => e.type === 'run.status' && e.status === 'cancelled')).toHaveLength(3);
});

it('rolls back the whole finalization if the final event cannot be appended', () => {
  const { store, db, threadId } = setup();
  const lease = store.claim('a')!;
  const before = store.getThread(threadId);
  db.exec(`CREATE TRIGGER stop BEFORE INSERT ON events WHEN NEW.type='run.status'
    BEGIN SELECT RAISE(ABORT,'injected'); END`);
  expect(() => store.complete(lease, 'final')).toThrow('injected');
  expect(store.getThread(threadId)).toEqual(before);
  db.exec('DROP TRIGGER stop');
  expect(store.complete(lease, 'final').status).toBe('succeeded');
});

it('quarantines a broken chain instead of guessing which job to restart', () => {
  const { store, step, db, root } = setup();
  const child = store.delegate(store.claim('worker')!, step);
  db.exec('DELETE FROM delegations');
  expect(store.hasOrphans()).toBe(true);
  expect(store.reconcile()).toEqual({ recovered: 0, consumed: 0 });
  expect(store.claim('worker')).toBeUndefined();
  expect(store.getRun(root.id).status).toBe('waiting_for_child');
  expect(store.getRun(child.id).status).toBe('queued');
});
