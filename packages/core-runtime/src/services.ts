import { randomUUID } from 'node:crypto';
import {
  BrainResultSchema, BrainSnapshotSchema, RoutineSchema, TimestampSchema, http,
  type ApiInput, type BrainScope, type BrainSnapshot, type BrainStore, type RoutineScan, type Run,
} from '@turnstone/shared';
import { Catalog } from './catalog.js';
import { RuntimeError, hash, mask } from './database.js';

export interface DurableBrain extends BrainStore {
  commit(input: ApiInput<'commitBrain'>, key?: string): ReturnType<BrainStore['commit']>;
  acknowledge?(scope: BrainScope, key: string): Promise<void>;
}

const scans = `SELECT r.*, coalesce(s.generation,0) AS generation, s.active
  FROM routines r LEFT JOIN routine_scans s ON s.routine_id=r.id`;

const futureBases = `SELECT r.id, r.next_run_at - c.base_at AS delay, coalesce(l.not_before,0) AS floor
  FROM routine_cadence c JOIN routines r ON r.id=c.routine_id
  LEFT JOIN routine_scans s ON s.routine_id=r.id
  LEFT JOIN legacy_routine_deadlines l ON l.routine_id=r.id
  WHERE c.base_at>? AND r.enabled=1 AND c.generation=coalesce(s.generation,0)
    AND r.next_run_at IN (c.base_at, c.base_at+r.interval_ms)
    AND r.next_run_at>coalesce(l.not_before,0)`;

function routine(row: Record<string, unknown>) {
  return RoutineSchema.parse({
    id: row.id, threadId: row.thread_id, childBotId: row.child_bot_id, repository: row.repository,
    intervalMs: row.interval_ms, enabled: row.enabled === 1, nextRunAt: row.next_run_at,
    lastSuccessAt: row.last_success_at,
  });
}

function verifySnapshot(snapshot: BrainSnapshot, scope: BrainScope) {
  if (hash(snapshot.scope) !== hash(scope) ||
    snapshot.entries.some(entry => entry.markdown !== mask(entry.markdown))) throw new RuntimeError('conflict');
}

export class Services extends Catalog {
  private routine(id: string) {
    const row = this.get('SELECT * FROM routines WHERE id=?', id);
    if (!row) throw new RuntimeError('not_found');
    return routine(row);
  }

  listRoutines() {
    return this.db.prepare('SELECT * FROM routines ORDER BY rowid').all().map(routine);
  }

  createRoutine(key: string, input: ApiInput<'createRoutine'>) {
    const value = http.createRoutine.input.parse(input);
    return this.once('createRoutine', key, hash(value), RoutineSchema, now => {
      const id = randomUUID();
      if (this.thread(value.threadId).botId === this.bot(value.childBotId).id ||
        !Number.isSafeInteger(now + value.intervalMs)) throw new RuntimeError('invalid_request');
      this.run('INSERT INTO routines VALUES (?,?,?,?,?,?,?,NULL)', id, value.threadId, value.childBotId,
        value.repository, value.intervalMs, Number(value.enabled), now);
      if (value.enabled) this.setCadence(id, 0, now);
      return this.routine(id);
    });
  }

  setRoutineEnabled(key: string, input: ApiInput<'setRoutineEnabled'>) {
    const value = http.setRoutineEnabled.input.parse(input);
    return this.once('setRoutineEnabled', key, hash(value), RoutineSchema, now => {
      const changed = this.run(`UPDATE routines SET enabled=?,next_run_at=max(?,coalesce(
        (SELECT not_before FROM legacy_routine_deadlines WHERE routine_id=routines.id),0))
        WHERE id=? AND enabled<>?`,
        Number(value.enabled), now, value.routineId, Number(value.enabled));
      const current = this.routine(value.routineId);
      if (changed.changes) {
        const generation = this.advanceScan(current.id, false);
        this.setCadence(current.id, generation, current.enabled && current.nextRunAt === now ? now : null);
      }
      return current;
    });
  }

  routineChild(run: Run) {
    const row = this.get(`SELECT child_bot_id FROM routines JOIN routine_items
      ON routines.id=routine_items.routine_id WHERE run_id=?`, run.id);
    if (row) return { childBotId: String(row.child_bot_id), prompt: run.prompt, stepKey: 'review' };
  }

  private advanceScan(id: string, active: boolean) {
    const row = this.get(`INSERT INTO routine_scans (routine_id,generation,active) VALUES (?,1,?)
      ON CONFLICT(routine_id) DO UPDATE SET generation=generation+1, active=excluded.active
      RETURNING generation`, id, Number(active));
    return Number(row!.generation);
  }

  private setCadence(id: string, generation: number, base: number | null) {
    if (base === null) this.run('DELETE FROM routine_cadence WHERE routine_id=?', id);
    else this.run(`INSERT INTO routine_cadence (routine_id,generation,base_at) VALUES (?,?,?)
      ON CONFLICT(routine_id) DO UPDATE SET generation=excluded.generation,base_at=excluded.base_at`,
    id, generation, base);
  }

  private rebaseCadence(tick: number) {
    // Avoid writer admission on ordinary ticks. Recheck both the clock and generation under the lock.
    if (!this.get(futureBases + ' LIMIT 1', tick)) return;
    this.transaction(dbNow => {
      if (!this.canClaim()) return;
      const now = Math.max(tick, dbNow);
      for (const row of this.db.prepare(futureBases).all(now)) {
        const id = String(row.id);
        const next = now + Number(row.delay);
        const floor = Number(row.floor);
        this.run('UPDATE routines SET next_run_at=? WHERE id=?', Math.max(next, floor), id);
        this.setCadence(id, this.advanceScan(id, false), next > floor ? now : null);
      }
    });
  }

  // Read under the same writer lock as the effect: a toggle can reuse next_run_at.
  private matchingScan(r: RoutineScan, requireActive: boolean) {
    if (!this.canClaim()) return;
    const row = this.get(scans + ' WHERE r.id=? AND r.enabled=1', r.id);
    if (!row || row.generation !== r.generation || row.next_run_at !== r.nextRunAt ||
      row.repository !== r.repository || (requireActive && row.active !== 1)) return;
    return routine(row);
  }

  private finishScan(r: RoutineScan, apply: () => void) {
    this.transaction(() => {
      if (!this.matchingScan(r, true)) return;
      apply();
      this.run('UPDATE routine_scans SET active=0 WHERE routine_id=?', r.id);
    });
  }

  readonly routines = {
    // A response can extend the connection's deadline even after its scan was fenced.
    githubCooldown: {
      processScope: () => 'sqlite:' + this.db.location(),
      read: (connection: string) => Number(this.get(
        'SELECT blocked_until FROM github_cooldowns WHERE connection=?', connection,
      )?.blocked_until ?? 0),
      readElapsed: (connection: string, boot: string) => Number(this.get(
        'SELECT elapsed_until FROM github_cooldowns WHERE connection=? AND boot_key=?', connection, boot,
      )?.elapsed_until ?? 0),
      extend: (connection: string, until: number, timer?: { boot: string; until: number }) => {
        this.run(`INSERT INTO github_cooldowns (connection, blocked_until, boot_key, elapsed_until) VALUES (?,?,?,?)
          ON CONFLICT(connection) DO UPDATE SET blocked_until=max(blocked_until,excluded.blocked_until),
            boot_key=coalesce(excluded.boot_key,boot_key),
            elapsed_until=CASE WHEN excluded.boot_key IS NULL THEN elapsed_until
              WHEN excluded.boot_key=boot_key THEN max(elapsed_until,excluded.elapsed_until)
              ELSE excluded.elapsed_until END`,
        connection, TimestampSchema.parse(until), timer?.boot ?? null, timer ? TimestampSchema.parse(timer.until) : null);
      },
    },

    due: (now: number): RoutineScan[] => {
      this.rebaseCadence(TimestampSchema.parse(now));
      return this.db.prepare(scans + ' WHERE r.enabled=1 AND r.next_run_at<=? ORDER BY r.next_run_at,r.rowid')
        .all(now).map(row => ({ ...routine(row), generation: Number(row.generation) }));
    },

    claim: (r: RoutineScan, next: number): RoutineScan | false => this.transaction(() => {
      const current = this.matchingScan(r, false);
      if (!current || next <= current.nextRunAt) return false;
      this.run('UPDATE routines SET next_run_at=? WHERE id=?', TimestampSchema.parse(next), r.id);
      const generation = this.advanceScan(r.id, true);
      const base = next - current.intervalMs;
      this.setCadence(r.id, generation, base >= current.nextRunAt ? base : null);
      return { ...current, nextRunAt: next, generation };
    }),

    detailCursor: {
      read: (r: RoutineScan) => {
        const row = this.get('SELECT after_pr FROM routine_detail_cursors WHERE routine_id=?', r.id);
        return row ? Number(row.after_pr) : undefined;
      },
      stopAfter: (r: RoutineScan, pr: number) => this.finishScan(r, () => {
        this.run(`INSERT INTO routine_detail_cursors (routine_id,after_pr) VALUES (?,?)
          ON CONFLICT(routine_id) DO UPDATE SET after_pr=excluded.after_pr`, r.id, pr);
      }),
    },

    has: (r: RoutineScan, pr: number): boolean =>
      !!this.get('SELECT 1 FROM routine_items WHERE routine_id=? AND pr_number=?', r.id, pr),

    enqueue: (r: RoutineScan, pr: number, prompt: string) => this.transaction(now => {
      const current = this.matchingScan(r, true);
      if (!current || this.routines.has(r, pr)) return false;
      const { threadId } = current;
      const input = http.startRun.input.parse({ threadId, prompt });
      const run = this.enqueue(threadId, this.thread(threadId).botId, { origin: 'routine' }, input.prompt, now);
      this.run('INSERT INTO routine_items VALUES (?,?,?)', r.id, pr, run.id);
      return true;
    }),

    success: (r: RoutineScan, now: number) => this.finishScan(r, () => {
      this.run('UPDATE routines SET last_success_at=? WHERE id=?', TimestampSchema.parse(now), r.id);
      this.run('DELETE FROM routine_detail_cursors WHERE routine_id=?', r.id);
    }),
    defer: (r: RoutineScan, retryAt: number) => this.finishScan(r, () => {
      this.run('UPDATE routines SET next_run_at=? WHERE id=?', TimestampSchema.parse(retryAt), r.id);
      this.setCadence(r.id, r.generation, null);
    }),
  };

  private remember(snapshot: BrainSnapshot, now: number) {
    this.run(`INSERT OR IGNORE INTO idempotency_keys VALUES ('brainBase', ?, ?, 'null', ?)`,
      hash(snapshot), snapshot.digest, now);
  }

  async readBrain(brain: DurableBrain, scope: BrainScope) {
    if (scope.kind === 'bot') this.bot(scope.botId);
    const snapshot = BrainSnapshotSchema.parse(await brain.read(scope));
    verifySnapshot(snapshot, scope);
    this.transaction(now => this.remember(snapshot, now));
    return snapshot;
  }

  private readonly committing = new Map<string, Promise<void>>();

  async commitBrain(brain: DurableBrain, key: string, input: ApiInput<'commitBrain'>) {
    const digest = hash(input);
    const scope = input.base.scope;
    while (this.committing.has(key)) await this.committing.get(key);
    const cached = this.cached('commitBrain', key, digest, BrainResultSchema);
    if (cached) {
      await brain.acknowledge?.(scope, key).catch(() => {});
      return cached;
    }
    if (input.changes.some(change => change.op === 'put' && mask(change.entry.markdown) !== change.entry.markdown))
      throw new RuntimeError('invalid_request');
    this.transaction(now => {
      if (!this.get("SELECT 1 FROM idempotency_keys WHERE scope='brainBase' AND key=? AND request_hash=?",
        hash(input.base), input.base.digest)) throw new RuntimeError('conflict');
      // Reserve across scopes before touching files; the Brain journal handles crash retries.
      this.run("INSERT OR IGNORE INTO idempotency_keys VALUES ('brainIntent', ?, ?, 'null', ?)", key, digest, now);
      if (!this.get("SELECT 1 FROM idempotency_keys WHERE scope='brainIntent' AND key=? AND request_hash=?",
        key, digest)) throw new RuntimeError('conflict');
    });
    const write = (async () => {
      const result = BrainResultSchema.parse(await brain.commit(input, key));
      verifySnapshot(result.snapshot, scope);
      const value = this.once('commitBrain', key, digest, BrainResultSchema, now => {
        this.remember(result.snapshot, now);
        this.run("DELETE FROM idempotency_keys WHERE scope='brainIntent' AND key=?", key);
        return result;
      });
      await brain.acknowledge?.(scope, key).catch(() => {});
      return value;
    })();
    this.committing.set(key, write.then(() => {}, () => {}));
    try {
      return await write;
    } finally {
      this.committing.delete(key);
    }
  }
}
