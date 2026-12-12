import { strict as assert } from 'node:assert';
import { join } from 'node:path';
import type { SQLInputValue } from 'node:sqlite';
import { RuntimeStore, StaleLease, type Step } from '@turnstone/core-runtime';
import type { Lease } from '@turnstone/shared';

interface Start {
  dataDir: string;
  point: string;
  now: number;
  steps: Step[];
  childId: string;
  lease: Lease;
}

process.once('message', ({ dataDir, point, now, steps, childId, lease }: Start) => {
  function park() {
    process.send!(point);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }
  class Store extends RuntimeStore {
    protected override now() { return now; }
    protected override get(sql: string, ...args: SQLInputValue[]) {
      if (point === 'migration' && sql === 'PRAGMA foreign_key_check') {
        assert.ok(this.db.isTransaction);
        assert.ok(super.get('SELECT 1 FROM fanouts'));
        park();
      }
      return super.get(sql, ...args);
    }
    prepare() {
      this.db.exec('PRAGMA busy_timeout=5000');
      const hooks: Record<string, string> = {
        secondEdge: 'AFTER INSERT ON delegations WHEN NEW.ordinal=1',
        beforeSeal: 'BEFORE UPDATE OF fanout_sealed ON fanouts',
        beforeChild: `AFTER INSERT ON events WHEN NEW.type='run.status'
          AND json_extract(NEW.payload,'$.status')='succeeded'`,
        beforeJoin: `AFTER INSERT ON events WHEN NEW.type='run.status'
          AND json_extract(NEW.payload,'$.status')='queued'`,
      };
      if (hooks[point]) {
        this.db.function('park', () => { park(); return null; });
        this.db.exec('CREATE TEMP TRIGGER stop ' + hooks[point] + ' BEGIN SELECT park(); END');
      }
    }
  }
  const store = new Store(join(dataDir, 'runtime.sqlite'), 100);
  store.prepare();
  if (point === 'race') {
    process.once('message', () => {
      store.complete(lease, childId);
      store.reconcile();
      assert.throws(() => store.complete(lease, 'duplicate'), StaleLease);
      store.reconcile();
      store.close();
      process.disconnect();
    });
    process.send!('ready');
    return;
  }
  store.onCommit(events => {
    if (point === 'delegated' && events.some(e => e.type === 'delegation.created')) park();
    if (point === 'afterChild' && events.some(e => e.type === 'run.status' && e.status === 'succeeded')) park();
    if (point === 'afterJoin' && events.some(e => e.type === 'run.status' && e.status === 'queued')) park();
  });
  if (steps) {
    store.delegate(store.claim('parent')!, steps);
  } else {
    const final = store.claim('child', childId)!;
    assert.equal(final.runId, childId);
    if (point === 'claimed') park();
    store.complete(final, childId);
    store.reconcile();
  }
  throw new Error('Missed boundary: ' + point);
});
