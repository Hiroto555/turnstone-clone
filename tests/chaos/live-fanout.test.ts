import { fork } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, onTestFinished, test } from 'vitest';
import { eventSubscription, readSchema, RuntimeStore, StaleLease, type RuntimeEvent } from '@turnstone/core-runtime';
import { killAt, profile } from './harness.js';
import { httpReplay } from './live-runtime.js';
import { inspect } from './probe.js';

const processUrl = new URL('./fanout-child.ts', import.meta.url);

class Clock extends RuntimeStore {
  time = 1000;
  protected override now() { return this.time; }
}

function setup() {
  const dataDir = profile();
  const path = join(dataDir, 'runtime.sqlite');
  const store = new Clock(path, 100);
  const bot = { provider: 'mock', instructions: '', model: 'test' } as const;
  const parent = store.createBot('root', { name: 'root', ...bot });
  const steps = ['a', 'b', 'c'].map(stepKey => ({
    childBotId: store.createBot(stepKey, { ...bot, name: stepKey }).id, stepKey, prompt: stepKey,
  }));
  const { id: threadId } = store.createThread('thread', { botId: parent.id });
  const { id: root } = store.startRun('run', { threadId, prompt: 'question' });
  return { dataDir, path, store, root, steps, threadId };
}

async function finish(dataDir: string, root: string, threadId: string) {
  const path = join(dataDir, 'runtime.sqlite');
  const store = new Clock(path, 100);
  try {
    store.time = 5000;
    store.reconcile();
    expect(store.reconcile()).toEqual({ recovered: 0, consumed: 0 });
    const parent = store.claim('summary')!;
    expect(parent.runId).toBe(root);
    store.complete(parent, 'answer');
    expect(() => store.complete(parent, 'late')).toThrow(StaleLease);
  } finally { store.close(); }
  const reopened = new Clock(path);
  try {
    expect(reopened.reconcile()).toEqual({ recovered: 0, consumed: 0 });
    expect(reopened.claim('duplicate')).toBeUndefined();
    expect(reopened.hasOrphans()).toBe(false);
  } finally { reopened.close(); }
  const saved = inspect(dataDir);
  expect(saved.integrity).toEqual([{ integrity_check: 'ok' }]);
  expect(saved.foreignKeys).toEqual([]);
  expect(saved.leases).toEqual([]);
  expect(saved.runs.map(r => r.status)).toEqual(Array(4).fill('succeeded'));
  expect(saved.delegations).toHaveLength(3);
  expect(saved.delegations.every(d => d.resolved !== null)).toBe(true);
  expect(saved.events.filter(e => e.type === 'delegation.resolved')).toHaveLength(3);
  const statuses = saved.events.flatMap(e => e.type === 'run.status' && e.runId === root ? [e.status] : []);
  expect(statuses.slice(statuses.indexOf('waiting_for_child'))).toEqual([
    'waiting_for_child', 'queued', 'running', 'succeeded',
  ]);
  expect(saved.messages.filter(m => m.role === 'assistant')).toMatchObject([{ runId: root, content: 'answer' }]);
  const rendered: RuntimeEvent[] = [];
  const subscription = eventSubscription(threadId, event => rendered.push(event));
  for (let boot = 0; boot < 2; boot++)
    await subscription.consume(httpReplay(dataDir, threadId, subscription.headers()));
  expect(rendered).toEqual(saved.events);
  expect(rendered.filter(e => e.type === 'message.created' && e.message.role === 'assistant')).toHaveLength(1);
}

test('SIGKILL during backfill preserves v1 for a second migration and a single resume', async () => {
  const dataDir = profile();
  const path = join(dataDir, 'runtime.sqlite');
  const db = new DatabaseSync(path);
  onTestFinished(() => db.close());
  db.exec(readSchema());
  db.exec(`INSERT INTO bots VALUES ('p','P','','mock','test',0), ('c','C','','mock','test',0);
    INSERT INTO threads VALUES ('t','p',0);
    INSERT INTO runs VALUES
      ('p','t','p',NULL,'question','waiting_for_child',1,0,NULL,NULL,0,0),
      ('c','t','c','p','task','succeeded',1,0,'answer',NULL,0,0);
    INSERT INTO delegations VALUES ('p','task','c',0,NULL)`);
  await killAt(processUrl, { dataDir }, 'migration');
  expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 1 });
  expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='fanouts'").get()).toBeUndefined();
  for (const boot of [1, 2]) {
    const store = new RuntimeStore(path);
    try {
      expect(store.reconcile().consumed).toBe(Number(boot === 1));
      expect(store.reconcile().consumed).toBe(0);
      expect(store.getRun('c').attempt).toBe(1);
      expect(store.events('t').map(e => e.type)).toEqual(['delegation.resolved', 'run.status']);
      expect(store.getRun('p').status).toBe('queued');
    } finally { store.close(); }
  }
});

test.each(['secondEdge', 'beforeSeal', 'delegated'])('SIGKILL at %s exposes zero or all children', async point => {
  const { store, steps, root, dataDir, path, threadId } = setup();
  store.close();
  const count = point === 'delegated' ? 3 : 0;
  await killAt(processUrl, { dataDir, steps, now: 1000 }, point, async () => {
    expect(inspect(dataDir).delegations).toHaveLength(count);
  });
  expect(inspect(dataDir).runs).toHaveLength(1 + count);
  const next = new Clock(path, 100);
  try {
    next.time = 1100;
    next.reconcile();
    next.time = 1600;
    if (!count) next.delegate(next.claim('retry')!, steps);
    for (const { child } of next.children(root)) next.complete(next.claim('child', child.id)!, child.id);
  } finally { next.close(); }
  await finish(dataDir, root, threadId);
});

test.each(['beforeChild', 'afterChild', 'beforeJoin', 'afterJoin'])(
  'SIGKILL at %s, double reconcile and replay resume the parent exactly once', async point => {
    const { store, steps, root, dataDir, path, threadId } = setup();
    const children = store.delegate(store.claim('parent')!, steps);
    for (const child of [children[2]!, children[0]!]) {
      store.complete(store.claim('child', child.id)!, child.id);
      expect(store.reconcile().consumed).toBe(1);
      expect(store.getRun(root).status).toBe('waiting_for_child');
    }
    store.close();
    const childId = children[1]!.id;
    await killAt(processUrl, { dataDir, now: 1000, childId }, point);
    const saved = inspect(dataDir);
    expect(saved.runs[0]!.status).toBe(point === 'afterJoin' ? 'queued' : 'waiting_for_child');
    expect(saved.runs[2]!.status).toBe(point === 'beforeChild' ? 'running' : 'succeeded');
    expect(saved.delegations.filter(d => d.resolved === null)).toHaveLength(point === 'afterJoin' ? 0 : 1);
    const next = new Clock(path, 100);
    try {
      next.time = 1100;
      expect(next.reconcile()).toEqual({
        recovered: Number(point === 'beforeChild'), consumed: Number(['afterChild', 'beforeJoin'].includes(point)),
      });
      expect(next.reconcile()).toEqual({ recovered: 0, consumed: 0 });
      if (point === 'beforeChild') {
        expect(next.claim('early')).toBeUndefined();
        next.time = 1600;
        next.complete(next.claim('retry', childId)!, childId);
      }
      expect(next.getRun(childId).attempt).toBe(point === 'beforeChild' ? 2 : 1);
    } finally { next.close(); }
    await finish(dataDir, root, threadId);
  },
);

test('three independent writers race completions, duplicates and reconciliation', async () => {
  const { store, dataDir, steps, root, threadId } = setup();
  const children = store.delegate(store.claim('parent')!, steps);
  const writers = children.map(({ id }) => {
    const proc = fork(processUrl, { execArgv: [], timeout: 10_000, killSignal: 'SIGKILL' });
    const exit = once(proc, 'close');
    onTestFinished(async () => {
      if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
      await exit;
    });
    const ready = Promise.race([once(proc, 'message'), exit]);
    proc.send({ dataDir, point: 'race', now: 1000, childId: id, lease: store.claim('c', id) });
    return { proc, ready, exit };
  });
  store.close();
  await Promise.all(writers.map(async w => expect((await w.ready)[0]).toBe('ready')));
  for (const { proc } of writers) proc.send('commit');
  await Promise.all(writers.map(async w => expect(await w.exit).toEqual([0, null])));
  await finish(dataDir, root, threadId);
});

test('quarantining one poison child cancels both active and queued siblings on recovery', async () => {
  const { store, steps, dataDir, root } = setup();
  onTestFinished(() => store.close());
  const [poison, active] = store.delegate(store.claim('parent')!, steps);
  for (const now of [1000, 1600, 2700]) {
    await killAt(processUrl, { dataDir, childId: poison!.id, now }, 'claimed');
    store.time = now + 100;
    const sibling = now === 2700 ? store.claim('sibling', active!.id) : undefined;
    expect(store.reconcile().recovered).toBe(1);
    expect(store.reconcile()).toEqual({ recovered: 0, consumed: 0 });
    if (sibling) expect(() => store.complete(sibling, 'late')).toThrow(StaleLease);
  }
  const saved = inspect(dataDir);
  expect(saved.runs).toMatchObject([
    { id: root, status: 'failed', error: 'child_failed' },
    { status: 'failed', attempt: 3, error: 'poison_pill_quarantined' },
    { status: 'cancelled', attempt: 1 }, { status: 'cancelled', attempt: 0 },
  ]);
  expect(saved.events.filter(e => e.type === 'run.status' && e.runId === root && e.status === 'failed')).toHaveLength(1);
  expect(saved.delegations.filter(d => d.resolved === null)).toEqual([]);
  expect(saved.leases).toEqual([]);
  expect(saved.messages.filter(m => m.role === 'assistant')).toEqual([]);
  expect(store.claim('again')).toBeUndefined();
});
