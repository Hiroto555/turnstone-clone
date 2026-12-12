import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LeaseSchema, MessageSchema, RuntimeEventSchema } from '../../packages/shared/dist/index.js';

// Independent oracle: no scheduler callbacks, in-memory queues or adapter-reported counts.
export function inspect(dir: string) {
  const db = new DatabaseSync(join(dir, 'runtime.sqlite'), { readOnly: true });
  try {
    const rows = (sql: string) => db.prepare(sql).all();
    const manual = new Set(rows("SELECT json_extract(response,'$.id') AS id FROM idempotency_keys WHERE scope='startRun'")
      .map(row => row.id));
    return {
      integrity: rows('PRAGMA integrity_check'),
      wal: rows('PRAGMA journal_mode'),
      foreignKeys: rows('PRAGMA foreign_key_check'),
      runs: rows('SELECT id,parent_run_id AS parent,status,attempt,result,error_code AS error FROM runs ORDER BY rowid'),
      leases: rows(`SELECT run_id AS runId,owner,attempt,heartbeat_at AS heartbeatAt,
        expires_at AS expiresAt FROM leases`).map(row => LeaseSchema.parse(row)),
      delegations: rows('SELECT parent_run_id AS parent,child_run_id AS child,resolved_at AS resolved FROM delegations'),
      messages: rows(`SELECT id,thread_id AS threadId,run_id AS runId,role,content,created_at AS createdAt
        FROM messages ORDER BY rowid`).map(row => MessageSchema.parse(
          manual.has(row.runId) ? { ...row, origin: 'manual' } : row)),
      events: rows('SELECT * FROM events ORDER BY id').map(row => RuntimeEventSchema.parse({
        ...JSON.parse(String(row.payload)), id: row.id, threadId: row.thread_id,
        ...(row.run_id === null ? {} : { runId: row.run_id }), createdAt: row.created_at, type: row.type,
      })),
    };
  } finally {
    db.close();
  }
}
