import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  canTransition, LeaseSchema, RunStatusSchema, type Lease, type RunStatus,
} from '../../packages/shared/dist/index.js';

const workspace = createRequire(new URL('../../packages/core-runtime/package.json', import.meta.url));
const ddl = readFileSync(workspace.resolve('@turnstone/shared/schema.sql'), 'utf8');

export type Stop = 'beforeCommit' | 'delegated' | 'claimed' | 'settled' | 'final';
export type Action = 'heartbeat' | 'release' | 'finish' | 'delta' | 'fail';

// Single-step worker. The test clock and scheduler are explicit; only SQLite survives a fork.
export class Runtime {
  private db: DatabaseSync;
  private stop?: Stop;
  now = 1_000;

  constructor(dir: string) {
    this.db = new DatabaseSync(join(dir, 'runtime.sqlite'));
    this.db.exec(ddl);
    this.db.exec('PRAGMA wal_autocheckpoint = 0');
  }

  close() { this.db.close(); }

  private transaction<T>(fn: () => T) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      this.db.exec('COMMIT');
      return value;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private checkpoint(point: Stop) {
    if (point !== this.stop) return;
    process.send!(point);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }

  private event(run: string, type: string, payload: object) {
    this.db.prepare(`INSERT INTO events(thread_id,run_id,type,payload,created_at)
      SELECT thread_id,id,?,?,? FROM runs WHERE id=?`).run(type, JSON.stringify(payload), this.now, run);
  }

  private status(id: string, to: RunStatus, result: string | null = null) {
    const row = this.db.prepare('SELECT status FROM runs WHERE id=?').get(id);
    const from = RunStatusSchema.parse(row?.status);
    if (!canTransition(from, to)) throw new Error(from + ' -> ' + to);
    const errorCode = to === 'failed' ? 'child_error' : null;
    this.db.prepare('UPDATE runs SET status=?,updated_at=?,result=?,error_code=? WHERE id=?')
      .run(to, this.now, result, errorCode, id);
    this.event(id, 'run.status', { status: to, errorCode });
  }

  private enqueue(id: string, thread: string, parent: string | null) {
    this.db.prepare(`INSERT INTO runs(id,thread_id,bot_id,parent_run_id,prompt,status,
      available_at,created_at,updated_at) VALUES(?,?,?,?,?,'queued',?,?,?)`)
      .run(id, thread, parent ? 'worker' : 'lead', parent, 'PR #42', this.now, this.now, this.now);
    this.event(id, 'run.status', { status: 'queued', errorCode: null });
  }

  start(id = 'parent', thread = 'thread') {
    this.transaction(() => {
      this.db.exec(`INSERT OR IGNORE INTO bots VALUES
        ('lead','lead','','mock','test',0),('worker','worker','','mock','test',0)`);
      this.db.prepare('INSERT OR IGNORE INTO threads VALUES (?,?,?)').run(thread, 'lead', this.now);
      this.enqueue(id, thread, null);
    });
  }

  claim(id: string, owner: string): Lease | undefined {
    return this.transaction(() => {
      const row = this.db.prepare(`UPDATE runs SET attempt=attempt+1
        WHERE id=? AND status='queued' AND available_at<=? RETURNING attempt`).get(id, this.now);
      if (!row) return;
      this.status(id, 'running');
      const lease = LeaseSchema.parse({
        runId: id, owner, attempt: row.attempt, heartbeatAt: this.now, expiresAt: this.now + 100,
      });
      this.db.prepare('INSERT INTO leases VALUES(?,?,?,?,?)')
        .run(id, owner, lease.attempt, this.now, lease.expiresAt);
      return lease;
    });
  }

  private valid(lease: Lease) {
    return this.db.prepare(`SELECT r.thread_id FROM leases l JOIN runs r ON l.run_id=r.id
      WHERE r.id=? AND status='running' AND owner=? AND l.attempt=? AND expires_at>?`)
      .get(lease.runId, lease.owner, lease.attempt, this.now);
  }

  private drop(id: string) {
    this.db.prepare('DELETE FROM leases WHERE run_id=?').run(id);
  }

  delegate(parent: Lease) {
    return this.transaction(() => {
      const run = this.valid(parent);
      if (!run) return false;
      const id = parent.runId;
      const child = id + '-child';
      this.enqueue(child, String(run.thread_id), id);
      this.db.prepare('INSERT INTO delegations VALUES(?,?,?,?,NULL)').run(id, 'review', child, this.now);
      this.event(id, 'delegation.created', { delegation: {
        parentRunId: id, childRunId: child, stepKey: 'review', createdAt: this.now, resolvedAt: null,
      } });
      this.status(id, 'waiting_for_child');
      this.drop(id);
      this.checkpoint('beforeCommit');
      return true;
    });
  }

  endTurn(lease: Lease) {
    // A turn that still owns the run but produced no answer really did fail.
    return this.apply(lease, 'fail');
  }

  cancel(id: string) {
    this.transaction(() => {
      const live = this.db.prepare(`SELECT id FROM runs WHERE (id=? OR parent_run_id=?)
        AND status IN ('running','queued','waiting_for_child')`).all(id, id);
      for (const row of live) {
        this.drop(String(row.id));
        this.status(String(row.id), 'cancelled');
      }
      this.db.prepare('UPDATE delegations SET resolved_at=? WHERE parent_run_id=? AND resolved_at IS NULL')
        .run(this.now, id);
    });
  }

  apply(lease: Lease, action: Action, text = 'review #42') {
    return this.transaction(() => {
      if (!this.valid(lease)) return false;
      const id = lease.runId;
      if (action === 'heartbeat') {
        this.db.prepare('UPDATE leases SET heartbeat_at=?,expires_at=? WHERE run_id=?')
          .run(this.now, this.now + 100, id);
      } else if (action === 'delta') {
        this.event(id, 'run.delta', { attempt: lease.attempt, text });
      } else {
        this.drop(id);
        if (action === 'release') this.status(id, 'queued');
        else if (action === 'fail') this.status(id, 'failed');
        else {
          this.status(id, 'succeeded', text);
          const root = this.db.prepare('SELECT thread_id FROM runs WHERE id=? AND parent_run_id IS NULL').get(id);
          if (root) {
            const message = { id: id + '-answer', threadId: root.thread_id, runId: id,
              role: 'assistant', content: text, createdAt: this.now };
            this.db.prepare('INSERT INTO messages VALUES(?,?,?,?,?,?)')
              .run(message.id, root.thread_id!, id, message.role, text, this.now);
            this.event(id, 'message.created', { message });
          }
        }
      }
      return true;
    });
  }

  reconcile() {
    this.transaction(() => {
      const expired = this.db.prepare(`SELECT id FROM runs LEFT JOIN leases ON id=run_id
        WHERE status='running' AND (expires_at IS NULL OR expires_at<=?)`).all(this.now);
      for (const row of expired) {
        this.drop(String(row.id));
        this.status(String(row.id), 'queued');
      }
      const pending = this.db.prepare(`SELECT d.*,c.status FROM delegations d
        JOIN runs c ON d.child_run_id=c.id JOIN runs p ON d.parent_run_id=p.id
        WHERE d.resolved_at IS NULL AND c.status IN ('succeeded','failed','cancelled')
        AND p.status='waiting_for_child'`).all();
      for (const row of pending) {
        const id = String(row.parent_run_id);
        this.db.prepare('UPDATE delegations SET resolved_at=? WHERE parent_run_id=? AND resolved_at IS NULL')
          .run(this.now, id);
        this.event(id, 'delegation.resolved', { delegation: {
          parentRunId: id, childRunId: row.child_run_id, stepKey: row.step_key,
          createdAt: row.created_at, resolvedAt: this.now,
        } });
        this.status(id, row.status === 'succeeded' ? 'queued' : 'failed');
      }
    });
  }

  run(point?: Stop) {
    if (point) {
      this.stop = point;
      this.start();
    }
    for (;;) {
      this.reconcile();
      const next = this.db.prepare("SELECT id,parent_run_id FROM runs WHERE status='queued' LIMIT 1").get();
      if (!next) return;
      const lease = this.claim(String(next.id), 'scheduler')!;
      if (next.parent_run_id) {
        this.checkpoint('claimed');
        this.apply(lease, 'finish');
        this.checkpoint('settled');
      } else {
        const done = this.db.prepare(`SELECT result FROM runs JOIN delegations ON id=child_run_id
          WHERE delegations.parent_run_id=? AND resolved_at IS NOT NULL`).get(lease.runId);
        if (done) {
          this.apply(lease, 'finish', 'summary: ' + done.result);
          this.checkpoint('final');
        } else {
          this.delegate(lease);
          this.checkpoint('delegated');
        }
      }
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.once('message', ({ dataDir, point, now }) => {
    const runtime = new Runtime(dataDir);
    runtime.now = now;
    runtime.run(point);
    runtime.close();
    process.disconnect();
  });
}
