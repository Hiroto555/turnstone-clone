import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Run } from './domain.js';

export interface OperationInput {
  operationId: string;
  runId: string;
  attempt: number;
  target: string;
  inputHash: string;
}

export type OperationOutcome =
  | { state: 'confirmed'; externalRef: string }
  | { state: 'failed' } // Definitive evidence of no effect, never a transport error.
  | { state: 'uncertain' };

export interface Operation extends OperationInput {
  state: 'claimed' | 'dispatched' | OperationOutcome['state'];
  externalRef: string | null;
  createdAt: number;
  updatedAt: number;
}

export type OperationLookup = (operation: Readonly<Operation>) => Promise<OperationOutcome>;

export interface McpCall { tool: string; arguments: unknown }
export interface McpWrite extends McpCall { operationId: string; runId: string; attempt: number }

export interface McpBindings {
  ledger: OperationLedger;
  knownSecrets(): readonly string[];
  isCurrent(runId: string, attempt: number): boolean;
}

export interface McpRegistration {
  knownSecrets(): readonly string[];
  planWrite(run: Readonly<Run>): McpCall | undefined;
  sandbox(bindings: McpBindings): {
    approveAndWrite(request: McpWrite, signal: AbortSignal): Promise<Operation | 'busy'>;
    close(): Promise<void>;
  };
}

const selectOperation = `SELECT operation_id AS operationId, run_id AS runId, attempt,
  target, input_hash AS inputHash, state, external_ref AS externalRef,
  created_at AS createdAt, updated_at AS updatedAt FROM external_operations`;

export function publicId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,128}$/.test(value) &&
    !/\bsk-|github_pat_|gh[pousr]_|bearer|^eyJ|^xox[baprs]-/i.test(value);
}

/** The host fixes the slot before approval. Neither attempt, arguments nor RPC ID identify intent. */
export function operationId(intentId: string, slot: string): string {
  if (!publicId(intentId) || !publicId(slot)) throw new Error('invalid_intent');
  return createHash('sha256').update(JSON.stringify([intentId, slot])).digest('hex');
}

// Simultaneous first opens can hit SQLITE_BUSY upgrading the journal lock even
// with busy_timeout. Only retry WAL setup, never a claim, dispatch or commit.
function enableWal(db: DatabaseSync) {
  for (let ms = 1; ; ms *= 2) {
    try {
      if (db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode !== 'wal')
        throw new Error('wal_required');
      return;
    } catch (error) {
      if ((error as { errcode?: number }).errcode !== 5 || ms > 32) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    }
  }
}

/** A private file, or the host's WAL/FULL writer for atomic lease recovery. */
export class OperationLedger {
  readonly #db: DatabaseSync;
  readonly #ownsConnection: boolean;
  readonly #secrets: () => readonly string[];

  constructor(path: string | DatabaseSync, knownSecrets: () => readonly string[] = () => []) {
    this.#secrets = knownSecrets;
    this.#ownsConnection = typeof path === 'string';
    this.#db = typeof path === 'string' ? new DatabaseSync(path) : path;
    if (this.#db.isTransaction) throw new Error('independent_commit_required');
    try {
      if (this.#ownsConnection) {
        this.#db.exec('PRAGMA busy_timeout=100');
        enableWal(this.#db);
        // A peer may still own the WAL writer during schema setup or the first
        // claim. Wait inside SQLite, never replay a statement or external send.
        this.#db.exec('PRAGMA synchronous=FULL; PRAGMA busy_timeout=2000');
      } else if (this.#db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal'
          || this.#db.prepare('PRAGMA synchronous').get()?.synchronous !== 2) {
        throw new Error('wal_full_required');
      }
      this.#db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS external_operations (
          operation_id TEXT PRIMARY KEY, run_id TEXT NOT NULL,
          attempt INTEGER NOT NULL CHECK(attempt > 0), target TEXT NOT NULL,
          input_hash TEXT NOT NULL CHECK(length(input_hash) = 64),
          state TEXT NOT NULL CHECK(state IN ('claimed','dispatched','uncertain','confirmed','failed')),
          external_ref TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          CHECK((state='confirmed') = (external_ref IS NOT NULL))
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS unresolved_effect ON external_operations(target, input_hash)
          WHERE state IN ('claimed','dispatched','uncertain');
        CREATE INDEX IF NOT EXISTS recover_attempt ON external_operations(run_id, attempt)
          WHERE state IN ('claimed','dispatched');
        CREATE INDEX IF NOT EXISTS unresolved_run ON external_operations(run_id)
          WHERE state IN ('claimed','dispatched','uncertain');
        COMMIT;
      `);
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      this.close();
      throw error;
    }
  }

  close() { if (this.#ownsConnection) this.#db.close(); }

  uncertain() {
    return this.#db.prepare(selectOperation + " WHERE state='uncertain' ORDER BY rowid")
      .all() as unknown as Operation[];
  }

  unresolved(runId: string) {
    return !!this.#db.prepare(`SELECT 1 FROM external_operations WHERE run_id=?
      AND state IN ('claimed','dispatched','uncertain') LIMIT 1`).get(runId);
  }

  get(operationId: string): Operation | undefined {
    const row = this.#db.prepare(selectOperation + ' WHERE operation_id=?').get(operationId);
    return row as unknown as Operation | undefined;
  }

  private safe(id: string) {
    return publicId(id) && !this.#secrets().some(secret => secret && id.includes(secret));
  }

  /** Each statement commits independently. Only the INSERT winner receives a dispatch capability. */
  claim({ operationId, runId, attempt, target, inputHash }: OperationInput) {
    if (this.#db.isTransaction) throw new Error('independent_commit_required');
    if (![operationId, runId, target, inputHash].every(id => this.safe(id)) || !Number.isSafeInteger(attempt) ||
        attempt < 1 || typeof inputHash !== 'string' || !/^[a-f0-9]{64}$/.test(inputHash))
      throw new Error('invalid_operation');
    const now = Date.now();
    const inserted = this.#db.prepare(`INSERT INTO external_operations
      (operation_id,run_id,attempt,target,input_hash,state,created_at,updated_at)
      VALUES (?,?,?,?,?,'claimed',?,?) ON CONFLICT DO NOTHING`)
      .run(operationId, runId, attempt, target, inputHash, now, now);
    if (!inserted.changes) {
      const row = this.get(operationId);
      if (!row) throw new Error('unresolved_effect');
      if (row.inputHash !== inputHash || row.target !== target) throw new Error('operation_conflict');
      return;
    }
    return {
      dispatch: async (send: () => Promise<OperationOutcome>): Promise<Operation> => {
        if (this.#db.isTransaction) throw new Error('independent_commit_required');
        const moved = this.#db.prepare(`UPDATE external_operations SET state='dispatched', updated_at=?
          WHERE operation_id=? AND state='claimed'`).run(Date.now(), operationId);
        if (!moved.changes) return this.get(operationId)!;
        return this.settle(operationId, 'dispatched', send);
      },
    };
  }

  /** At startup the host checks these owners against live workers before recovery. */
  inFlight() {
    return this.#db.prepare(`SELECT DISTINCT run_id AS runId, attempt FROM external_operations
      WHERE state IN ('claimed','dispatched')`).all() as { runId: string; attempt: number }[];
  }

  /** Call only after fencing this exact worker attempt, before scheduling any retries. */
  recover(runId: string, attempt: number) {
    return this.#db.prepare(`UPDATE external_operations SET state='uncertain', updated_at=?
      WHERE run_id=? AND attempt=? AND state IN ('claimed','dispatched')`)
      .run(Date.now(), runId, attempt).changes;
  }

  async reconcile(operationId: string, lookupExternalStatus: OperationLookup): Promise<Operation> {
    const row = this.get(operationId);
    if (!row) throw new Error('unknown_operation');
    if (row.state !== 'uncertain') return row;
    return this.settle(operationId, 'uncertain', () => lookupExternalStatus(Object.freeze(row)));
  }

  private async settle(id: string, from: 'dispatched' | 'uncertain', lookup: () => Promise<OperationOutcome>) {
    let state: OperationOutcome['state'] = 'uncertain';
    let ref: string | null = null;
    try {
      const outcome = await lookup();
      if (outcome.state === 'failed') state = 'failed';
      else if (outcome.state === 'confirmed') {
        const receipt = outcome.externalRef;
        if (this.safe(receipt)) {
          state = 'confirmed';
          ref = receipt;
        }
      }
    } catch {
      // A disconnected sender or failed status query provides no evidence either way.
    }
    if (state !== from) {
      this.#db.prepare(`UPDATE external_operations SET state=?, external_ref=?, updated_at=?
        WHERE operation_id=? AND state=?`).run(state, ref, Date.now(), id, from);
    }
    return this.get(id)!;
  }
}
