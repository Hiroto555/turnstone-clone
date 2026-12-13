import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { OperationLedger } from '@turnstone/shared/operation-ledger';
import {
  IdempotencyKeySchema, MAX_FANOUT, RuntimeEventSchema, type ApiError, type RuntimeEvent,
} from '@turnstone/shared';

export function readSchema(): string {
  return readFileSync(new URL(import.meta.resolve('@turnstone/shared/schema.sql')), 'utf8');
}

export class RuntimeError extends Error {
  constructor(readonly code: ApiError['code']) {
    super(code);
  }
}

// Only failed writer admission can be retried. Never replay an operation or COMMIT.
export class WriterBusy extends Error {}

export async function retryBusy<T>(write: () => T, budgetMs: number, signal?: AbortSignal) {
  const deadline = performance.now() + budgetMs;
  for (let retry = 0; ; retry++) {
    signal?.throwIfAborted();
    try {
      return write();
    } catch (error) {
      if (!(error instanceof WriterBusy) || retry >= 16) throw error;
      const wait = Math.ceil((0.5 + Math.random()) * Math.min(80, 5 * 2 ** retry));
      if (performance.now() + wait >= deadline) throw error;
      await delay(wait, undefined, { signal });
      if (performance.now() >= deadline) throw error;
    }
  }
}

export interface WalSample {
  log: number;
  checkpointed: number;
  lag: number | null;
  stalledMs: number;
  busy: boolean;
}

export function hash(input: unknown): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

export function mask(text: string): string {
  return text
    .replace(/\b(?:sk-|gh[pours]_|github_pat_)[\w-]+/gi, '[redacted]')
    .replace(/\bBearer\s+[\w.~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|password|client_secret|cookie|[?&]code)["']?\s*[:=]\s*["']?)[^"'\r\n&]+/gi, '$1[redacted]');
}

type EventData<T> = T extends RuntimeEvent ? Omit<T, 'id' | 'createdAt' | 'threadId' | 'runId'> : never;
type Parse<T> = { parse(input: unknown): T };

// The first message event survives release of a failed PR reservation. Older
// ledgers only have positive evidence in the reservation or startRun receipt.
export function turnOrigin(runId: 'messages.run_id' | 'events.run_id' | 'runs.id' | 'a.run_id') {
  return `coalesce((SELECT json_extract(first.payload, '$.message.origin') FROM events first
    WHERE first.run_id=${runId} AND first.type='message.created'
      AND json_extract(first.payload, '$.message.role')='user'), CASE
    WHEN EXISTS (SELECT 1 FROM routine_items ri WHERE ri.run_id=${runId}) THEN 'routine'
    WHEN EXISTS (SELECT 1 FROM idempotency_keys k WHERE k.scope='startRun'
      AND CAST(json_extract(k.response, '$.id') AS TEXT)=${runId}) THEN 'manual'
    ELSE 'unknown' END)`;
}

export class Ledger {
  protected readonly generation: string;
  protected readonly db: DatabaseSync;
  protected readonly operations: OperationLedger;
  protected knownSecrets: () => readonly string[] = () => [];
  private pending: RuntimeEvent[] = [];
  private readonly listeners = new Set<(events: RuntimeEvent[]) => void>();
  private nextCheckpoint = 0;
  private checkpointDelay = 1000;
  private stalledSince: number | undefined;
  private lastCheckpointed = 0;

  constructor(path: string, private readonly desktop?: { mainPid: number }) {
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA busy_timeout=5000');
      this.db.exec('PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON');
      const version = this.schemaVersion();
      if (this.get('PRAGMA journal_mode=WAL')?.journal_mode !== 'wal') throw new Error('wal_required');
      this.db.exec('PRAGMA synchronous=FULL');
      this.migrate(version);
      this.operations = new OperationLedger(this.db, () => this.knownSecrets());
      // Protect the writer connection; independent repairs are checked by hasOrphans().
      this.db.exec(`CREATE TEMP TRIGGER keep_edges BEFORE DELETE ON delegations
        BEGIN SELECT RAISE(ABORT, 'immutable_edge'); END`);
      // SQLite appends rowid to the index, allowing a backwards bounded resume on existing v1 profiles.
      this.db.exec("CREATE INDEX IF NOT EXISTS recent_replies ON messages(thread_id) WHERE role='assistant'");
      this.db.exec(`CREATE INDEX IF NOT EXISTS start_run_receipts
        ON idempotency_keys(CAST(json_extract(response, '$.id') AS TEXT)) WHERE scope='startRun'`);
      this.generation = randomUUID();
      if (desktop) this.transaction(() => {
        // An orphan can receive a queued start after its replacement is ready.
        // Check under the writer lock so no replacement can publish between check and write.
        if (desktop.mainPid !== process.ppid || desktop.mainPid <= 0) throw new Error('stale_parent');
        process.kill(desktop.mainPid, 0);
        this.db.exec(`CREATE TABLE IF NOT EXISTS desktop_owner (
          singleton INTEGER PRIMARY KEY CHECK (singleton=1), generation TEXT NOT NULL
        ) STRICT`);
        this.run(`INSERT INTO desktop_owner VALUES (1,?)
          ON CONFLICT(singleton) DO UPDATE SET generation=excluded.generation`, this.generation);
      });
      // DatabaseSync blocks the entire event loop, including other runs' heartbeats.
      this.db.exec('PRAGMA busy_timeout=5');
    } catch (error) {
      this.close();
      throw error;
    }
  }

  // Check inside the same BEGIN IMMEDIATE as the claim, not just when a sweep starts.
  protected canClaim() {
    return !this.desktop || !!this.get('SELECT 1 FROM desktop_owner WHERE generation=?', this.generation);
  }

  private schemaVersion() {
    const version = this.get('PRAGMA user_version')!.user_version;
    if (version === 0 && !this.get('SELECT 1 FROM sqlite_schema LIMIT 1')) return 0;
    if (version === 1) return 1;
    if (version === 2 && this.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='fanouts'")) return 2;
    throw new Error('unsupported_schema');
  }

  private migrate(initialVersion: number) {
    const hasRecovery = () => this.get(`SELECT count(*) n FROM sqlite_schema WHERE type='table'
      AND name IN ('lease_processes','crash_recoveries')`)!.n === 2;
    const hasElapsed = () => this.get("SELECT 1 FROM pragma_table_info('github_cooldowns') WHERE name='elapsed_until'");
    if (initialVersion === 2 && hasRecovery() && hasElapsed() && this.get(`SELECT count(*) n FROM sqlite_schema
      WHERE type='table' AND name IN ('routine_scans','github_cooldowns','legacy_routine_deadlines',
        'routine_cadence','routine_detail_cursors','manual_delegations')`)!.n === 6) return;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const version = this.schemaVersion();
      // Reuse the frozen v1 DDL under our writer lock, never its version or indexes on v2.
      if (version === 0 || !hasRecovery()) {
        const section = version === 0
          ? /BEGIN IMMEDIATE;([\s\S]+)COMMIT;/
          : /(CREATE TABLE IF NOT EXISTS lease_processes[\s\S]+?)CREATE TABLE IF NOT EXISTS idempotency_keys/;
        const ddl = section.exec(readSchema())?.[1];
        if (!ddl) throw new Error('invalid_schema');
        this.db.exec(ddl);
      }
      if (version < 2) {
        this.db.exec(readFileSync(new URL(import.meta.resolve('@turnstone/shared/migrations/002-fanouts.sql')), 'utf8'));
        if (this.get('PRAGMA foreign_key_check') || this.hasOrphans() || this.get(`SELECT 1 FROM runs c
          LEFT JOIN delegations d ON d.child_run_id=c.id WHERE c.parent_run_id IS NOT NULL AND
          (d.child_run_id IS NULL OR (d.resolved_at IS NOT NULL AND c.status NOT IN ('succeeded','failed','cancelled')))
          LIMIT 1`)) throw new Error('invalid_delegations');
        this.db.exec('PRAGMA user_version=2');
      }
      // Missing rows represent generation zero, including routines from existing profiles.
      this.db.exec(`CREATE TABLE IF NOT EXISTS routine_scans (
        routine_id TEXT PRIMARY KEY REFERENCES routines(id) ON DELETE CASCADE,
        generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991),
        active INTEGER NOT NULL CHECK (active IN (0,1))
      ) STRICT`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS github_cooldowns (
        connection TEXT PRIMARY KEY,
        blocked_until INTEGER NOT NULL CHECK (blocked_until BETWEEN 0 AND 9007199254740991)
      ) STRICT`);
      // Recheck under the migration lock. Old wall-only deadlines have no known boot.
      if (!hasElapsed()) this.db.exec(`
        ALTER TABLE github_cooldowns ADD COLUMN boot_key TEXT;
        ALTER TABLE github_cooldowns ADD COLUMN elapsed_until INTEGER
          CHECK (elapsed_until BETWEEN 0 AND 9007199254740991)`);
      // Old schedules don't distinguish normal cadence, clock corrections and Retry-After.
      if (!this.get("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='legacy_routine_deadlines'")) {
        this.db.exec(`CREATE TABLE legacy_routine_deadlines (
          routine_id TEXT PRIMARY KEY REFERENCES routines(id) ON DELETE CASCADE,
          not_before INTEGER NOT NULL
        ) STRICT;
        INSERT INTO legacy_routine_deadlines SELECT id,next_run_at FROM routines`);
      }
      // No backfill: a previously stored deadline may be a Retry-After.
      this.db.exec(`CREATE TABLE IF NOT EXISTS routine_cadence (
        routine_id TEXT PRIMARY KEY REFERENCES routines(id) ON DELETE CASCADE,
        generation INTEGER NOT NULL CHECK (generation >= 0),
        base_at INTEGER NOT NULL CHECK (base_at >= 0)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS cadence_by_base ON routine_cadence(base_at)`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS routine_detail_cursors (
        routine_id TEXT PRIMARY KEY REFERENCES routines(id) ON DELETE CASCADE,
        after_pr INTEGER NOT NULL CHECK (after_pr BETWEEN 1 AND 9007199254740991)
      ) STRICT`);
      // The selection must survive a restart before the first worker claims the parent.
      this.db.exec(`CREATE TABLE IF NOT EXISTS manual_delegations (
        parent_run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL CHECK (ordinal >= 0 AND ordinal < ${MAX_FANOUT}),
        child_bot_id TEXT NOT NULL REFERENCES bots(id),
        PRIMARY KEY (parent_run_id, ordinal),
        UNIQUE (parent_run_id, child_bot_id)
      ) STRICT`);
      this.db.exec('COMMIT');
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
  }

  hasOrphans() {
    return !!this.get(`SELECT 1 FROM runs r WHERE
      (status='waiting_for_child' AND NOT EXISTS (
        SELECT 1 FROM open_fanouts WHERE parent_run_id=r.id))
      OR (status IN ('queued','running','waiting_for_child') AND parent_run_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM delegations d JOIN open_fanouts f ON f.parent_run_id=d.parent_run_id
          AND f.generation=d.parent_generation WHERE d.child_run_id=r.id AND d.resolved_at IS NULL))
      UNION ALL SELECT 1 FROM fanouts f WHERE joined_at IS NULL AND NOT EXISTS (
        SELECT 1 FROM open_fanouts o WHERE o.parent_run_id=f.parent_run_id AND o.generation=f.generation)
      LIMIT 1`);
  }

  close() {
    this.listeners.clear();
    this.db.close();
  }

  manageCheckpoints(enabled: boolean) {
    // SQLite's default auto-checkpoint retries on every commit above its threshold.
    this.db.exec(enabled ? 'PRAGMA wal_autocheckpoint=0' : 'PRAGMA wal_autocheckpoint=1000');
  }

  checkpoint(): WalSample | undefined {
    const now = performance.now();
    if (now < this.nextCheckpoint) return;
    const row = this.get('PRAGMA wal_checkpoint(PASSIVE)')!;
    const log = Number(row.log);
    const checkpointed = Number(row.checkpointed);
    const lag = log < 0 || checkpointed < 0 ? null : log - checkpointed;
    if (lag === 0 || (lag !== null && checkpointed !== this.lastCheckpointed)) {
      this.checkpointDelay = 1000;
      this.stalledSince = lag === 0 ? undefined : now;
    } else {
      this.stalledSince ??= now;
      this.checkpointDelay = Math.min(30_000, this.checkpointDelay * 2);
    }
    if (lag !== null) this.lastCheckpointed = checkpointed;
    this.nextCheckpoint = now + this.checkpointDelay;
    return { log, checkpointed, lag, stalledMs: now - (this.stalledSince ?? now), busy: !!row.busy };
  }

  onCommit(listener: (events: RuntimeEvent[]) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  protected get(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).get(...args);
  }

  protected run(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).run(...args);
  }

  protected one<T>(schema: Parse<T>, sql: string, ...args: SQLInputValue[]): T {
    const row = this.get(sql, ...args);
    if (!row) throw new RuntimeError('not_found');
    return schema.parse(row);
  }

  protected many<T>(schema: Parse<T>, sql: string, ...args: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...args).map(row => schema.parse(row));
  }

  protected now(): number {
    return Number(this.get("SELECT round(unixepoch('subsec') * 1000) AS ms")!.ms);
  }

  protected transaction<T>(operation: (now: number) => T, readOnly = false): T {
    try {
      this.db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
    } catch (error) {
      if (!readOnly && (error as { errcode?: number }).errcode === 5)
        throw new WriterBusy('writer_busy', { cause: error });
      throw error;
    }
    this.pending = [];
    let result: T;
    try {
      result = operation(this.now());
      this.db.exec('COMMIT');
    } catch (error) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK');
      throw error;
    }
    const events = this.pending;
    this.pending = [];
    if (events.length) {
      for (const notify of this.listeners) {
        try {
          notify(events);
        } catch {
          // Notification is advisory. A committed operation cannot be rolled back.
        }
      }
    }
    return result;
  }

  protected cached<T>(scope: string, key: string, digest: string, schema: Parse<T>): T | undefined {
    IdempotencyKeySchema.parse(key);
    const row = this.get('SELECT * FROM idempotency_keys WHERE scope=? AND key=?', scope, key);
    if (!row) return;
    if (row.request_hash !== digest) throw new RuntimeError('conflict');
    return schema.parse(JSON.parse(String(row.response)));
  }

  protected once<T>(scope: string, key: string, digest: string, schema: Parse<T>, action: (now: number) => T): T {
    return this.transaction(now => {
      const previous = this.cached(scope, key, digest, schema);
      if (previous !== undefined) return previous;
      const value = schema.parse(action(now));
      this.run('INSERT INTO idempotency_keys VALUES (?,?,?,?,?)', scope, key, digest, JSON.stringify(value), now);
      return value;
    });
  }

  protected append(threadId: string, runId: string | null, now: number, event: EventData<RuntimeEvent>) {
    const { type, ...payload } = event;
    const { lastInsertRowid } = this.run(
      'INSERT INTO events(thread_id,run_id,type,payload,created_at) VALUES(?,?,?,?,?)',
      threadId, runId, type, JSON.stringify(payload), now,
    );
    this.pending.push(RuntimeEventSchema.parse({
      ...event, id: Number(lastInsertRowid), threadId, createdAt: now, ...(runId && { runId }),
    }));
  }

  events(threadId: string, after = 0, limit = 64): RuntimeEvent[] {
    return this.db.prepare(`SELECT *, CASE WHEN type='message.created' THEN ${turnOrigin('events.run_id')} END origin
      FROM events WHERE thread_id=? AND id>? ORDER BY id LIMIT ?`)
      .all(threadId, after, limit).map(row => {
        const data = JSON.parse(String(row.payload));
        if (row.type === 'message.created') data.message.origin = row.origin;
        return RuntimeEventSchema.parse({
          ...data, type: row.type, id: row.id,
          threadId, createdAt: row.created_at, ...(row.run_id && { runId: row.run_id }),
        });
      });
  }
}
