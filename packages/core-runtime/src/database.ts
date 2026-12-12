import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  IdempotencyKeySchema, RuntimeEventSchema, type ApiError, type RuntimeEvent,
} from '@turnstone/shared';

export function readSchema(): string {
  return readFileSync(new URL(import.meta.resolve('@turnstone/shared/schema.sql')), 'utf8');
}

export class RuntimeError extends Error {
  constructor(readonly code: ApiError['code']) {
    super(code);
  }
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

export class Ledger {
  protected readonly db: DatabaseSync;
  private pending: RuntimeEvent[] = [];
  private readonly listeners = new Set<(events: RuntimeEvent[]) => void>();

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA busy_timeout=5000');
      const version = this.get('PRAGMA user_version')?.user_version;
      if (version === 0 && !this.get('SELECT 1 FROM sqlite_schema LIMIT 1')) {
        this.db.exec(readSchema());
      } else if (version !== 1) {
        throw new Error('unsupported_schema');
      }
      this.db.exec('PRAGMA foreign_keys=ON; PRAGMA recursive_triggers=ON');
      if (this.get('PRAGMA journal_mode=WAL')?.journal_mode !== 'wal') throw new Error('wal_required');
      this.db.exec('PRAGMA synchronous=FULL');
      // SQLite appends rowid to the index, allowing a backwards bounded resume on existing v1 profiles.
      this.db.exec("CREATE INDEX IF NOT EXISTS recent_replies ON messages(thread_id) WHERE role='assistant'");
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close() {
    this.listeners.clear();
    this.db.close();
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
    this.db.exec(readOnly ? 'BEGIN' : 'BEGIN IMMEDIATE');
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
    return this.db.prepare(`SELECT * FROM events WHERE thread_id=? AND id>? ORDER BY id LIMIT ?`)
      .all(threadId, after, limit).map(row => RuntimeEventSchema.parse({
        ...JSON.parse(String(row.payload)), type: row.type, id: row.id,
        threadId, createdAt: row.created_at, ...(row.run_id && { runId: row.run_id }),
      }));
  }
}
