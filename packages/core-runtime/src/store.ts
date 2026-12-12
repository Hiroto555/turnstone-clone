import { randomUUID } from 'node:crypto';
import {
  DelegationInputSchema, DelegationSchema, IdSchema, LeaseSchema, MAX_RETRY_AFTER_MS, RunSchema, canTransition, http,
  type ApiInput, type Delegation, type Lease, type Run, type RunStatus,
} from '@turnstone/shared';
import { delegations } from './catalog.js';
import { RuntimeError, hash, mask } from './database.js';
import { Services } from './services.js';

export type Step = { stepKey: string; childBotId: string; prompt: string };

const crashWindowMs = 5 * 60_000;

function processExited(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    // A suspended owner (or one we cannot signal) is not evidence of a crash.
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

export class StaleLease extends RuntimeError {
  constructor() {
    super('conflict');
  }
}

export class RuntimeStore extends Services {
  readonly leaseMs: number;
  private readonly generation = randomUUID();

  constructor(path: string, leaseMs = 30_000) {
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 3 || leaseMs > 2_147_483_647)
      throw new RangeError('invalid_lease');
    super(path);
    this.leaseMs = leaseMs;
  }

  override close() {
    try {
      // Even an already-expired attempt must not count against a clean shutdown.
      if (this.generation && this.get('SELECT 1 FROM lease_processes WHERE generation=?', this.generation)) {
        this.db.exec('PRAGMA busy_timeout=5000');
        this.run('DELETE FROM lease_processes WHERE generation=?', this.generation);
      }
    } finally {
      super.close();
    }
  }

  private transition(run: Run, status: RunStatus, now: number, errorCode: string | null = null,
    result: string | null = null, availableAt = now) {
    if (!canTransition(run.status, status)) throw new RuntimeError('conflict');
    this.run('DELETE FROM leases WHERE run_id=?', run.id);
    const change = this.run(`UPDATE runs SET status=?,attempt=attempt+?,updated_at=?,available_at=?,
      error_code=?,result=? WHERE id=? AND status=? AND attempt=?`,
      status, Number(status === 'running'), now, availableAt, errorCode, result, run.id, run.status, run.attempt);
    if (!change.changes) throw new RuntimeError('conflict');
    // An incomplete response never delivered a review. Free only that PR
    // reservation in the failure transaction, not cancellations or denials.
    if (!run.parentRunId && status === 'failed' && errorCode === 'invalid_response')
      this.run('DELETE FROM routine_items WHERE run_id=?', run.id);
    if (status === 'succeeded' && !run.parentRunId) this.message(run, 'assistant', result!, now);
    this.append(run.threadId, run.id, now, { type: 'run.status', status, errorCode });
    return this.getRun(run.id);
  }

  claim(owner: string, runId?: string): Lease | undefined {
    return this.transaction(now => {
      const row = this.get(`SELECT id, (SELECT count(*)>=2 OR coalesce(max(shared_exit),0)=1
        FROM crash_recoveries c WHERE c.run_id=r.id AND c.recovered_at>? AND c.recovered_at<=?) isolated
        FROM runs r WHERE status='queued' AND available_at<=?
        AND (? IS NULL OR r.id=?)
        AND (parent_run_id IS NULL OR EXISTS (
          SELECT 1 FROM delegations d JOIN runs p ON p.id=d.parent_run_id
          WHERE d.child_run_id=r.id AND d.resolved_at IS NULL AND p.status='waiting_for_child'))
        AND NOT EXISTS (SELECT 1 FROM delegations WHERE parent_run_id=r.id AND resolved_at IS NULL)
        ORDER BY available_at,rowid LIMIT 1`, now - crashWindowMs, now, now, runId ?? null, runId ?? null);
      if (!row) return;
      // Replay shared failures and the last automatic attempt alone to avoid blaming bystanders.
      if (this.get('SELECT 1 FROM lease_processes WHERE generation=? AND (isolated=1 OR ?=1)',
        this.generation, row.isolated!)) return;
      const run = this.transition(this.getRun(String(row.id)), 'running', now);
      const lease = LeaseSchema.parse({ runId: run.id, owner, attempt: run.attempt,
        heartbeatAt: now, expiresAt: now + this.leaseMs });
      this.run('INSERT INTO leases VALUES (?,?,?,?,?)', run.id, owner, run.attempt, now, lease.expiresAt);
      this.run('INSERT INTO lease_processes VALUES (?,?,?,?)', run.id, this.generation, process.pid, row.isolated!);
      return lease;
    });
  }

  private owned(lease: Lease, now: number) {
    if (!this.get(`SELECT 1 FROM leases l JOIN runs r ON r.id=l.run_id AND r.attempt=l.attempt
      WHERE l.run_id=? AND l.owner=? AND l.attempt=? AND l.expires_at>? AND r.status='running'`,
      lease.runId, lease.owner, lease.attempt, now)) throw new StaleLease();
    return this.getRun(lease.runId);
  }

  check(lease: Lease) {
    return this.transaction(now => this.owned(lease, now), true);
  }

  heartbeat(lease: Lease) {
    return this.transaction(now => {
      this.owned(lease, now);
      const expiresAt = now + this.leaseMs;
      this.run('UPDATE leases SET heartbeat_at=?,expires_at=? WHERE run_id=?', now, expiresAt, lease.runId);
      return { ...lease, heartbeatAt: now, expiresAt };
    });
  }

  delta(lease: Lease, text: string) {
    this.transaction(now => {
      const run = this.owned(lease, now);
      this.append(run.threadId, run.id, now, { type: 'run.delta', attempt: run.attempt, text: mask(text) });
    });
  }

  complete(lease: Lease, result: string) {
    return this.transaction(now => this.transition(this.owned(lease, now), 'succeeded', now, null, mask(result)));
  }

  fail(lease: Lease, code: string) {
    return this.transaction(now => this.transition(this.owned(lease, now), 'failed', now, IdSchema.parse(code)));
  }

  retry(lease: Lease, delayMs = 0) {
    if (!Number.isSafeInteger(delayMs) || delayMs < 0) throw new RuntimeError('invalid_request');
    return this.transaction(now =>
      this.transition(this.owned(lease, now), 'queued', now, null, null, now + Math.min(delayMs, MAX_RETRY_AFTER_MS)));
  }

  children(parentId: string) {
    return this.many(DelegationSchema, delegations + ' WHERE parent_run_id=? ORDER BY rowid', parentId)
      .map(edge => ({ edge, child: this.getRun(edge.childRunId) }));
  }

  delegate(lease: Lease, input: Step) {
    const { stepKey, childBotId, prompt } = DelegationInputSchema.parse({ ...input, parentRunId: lease.runId });
    return this.transaction(now => {
      const parent = this.owned(lease, now);
      const existing = this.children(parent.id).find(({ edge }) => edge.stepKey === stepKey);
      if (existing) {
        if (existing.child.botId !== childBotId || existing.child.prompt !== mask(prompt))
          throw new RuntimeError('conflict');
        return existing.child;
      }
      this.bot(childBotId);
      let ancestor = parent;
      for (let depth = 1; ; depth++) {
        if (ancestor.botId === childBotId || depth > 8) throw new RuntimeError('conflict');
        if (!ancestor.parentRunId) break;
        ancestor = this.getRun(ancestor.parentRunId);
      }
      const child = this.enqueue(parent.threadId, childBotId, parent.id, prompt, now);
      this.run('INSERT INTO delegations VALUES (?,?,?,?,NULL)', parent.id, stepKey, child.id, now);
      this.append(parent.threadId, parent.id, now, { type: 'delegation.created', delegation: {
        parentRunId: parent.id, stepKey, childRunId: child.id, createdAt: now, resolvedAt: null,
      } });
      this.transition(parent, 'waiting_for_child', now);
      return child;
    });
  }

  private resolve(parent: Run, edge: Delegation, now: number) {
    const change = this.run(`UPDATE delegations SET resolved_at=?
      WHERE parent_run_id=? AND child_run_id=? AND resolved_at IS NULL`, now, parent.id, edge.childRunId);
    if (!change.changes) throw new RuntimeError('conflict');
    this.append(parent.threadId, parent.id, now, {
      type: 'delegation.resolved', delegation: { ...edge, resolvedAt: now },
    });
  }

  hasOrphans() {
    return !!this.get(`SELECT 1 FROM runs r WHERE
      (status='waiting_for_child' AND NOT EXISTS (
        SELECT 1 FROM delegations d JOIN runs c ON c.id=d.child_run_id AND c.parent_run_id=r.id
        WHERE d.parent_run_id=r.id AND d.resolved_at IS NULL))
      OR (status IN ('queued','running') AND parent_run_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM delegations d JOIN runs p ON p.id=d.parent_run_id
        WHERE d.child_run_id=r.id AND d.resolved_at IS NULL AND p.status='waiting_for_child'))
      LIMIT 1`);
  }

  private recover(run: Run, now: number) {
    // A lost lease cannot make an already streaming external request safe to resend.
    if (this.bot(run.botId).provider !== 'mock' && this.get(`SELECT 1 FROM events
      WHERE thread_id=? AND run_id=? AND type='run.delta' AND json_extract(payload,'$.attempt')=? LIMIT 1`,
      run.threadId, run.id, run.attempt)) {
      this.transition(run, 'failed', now, 'interrupted');
      return;
    }
    const source = this.get(`SELECT p.pid, p.generation, l.owner FROM leases l
      JOIN lease_processes p ON p.run_id=l.run_id WHERE l.run_id=? AND l.attempt=?`, run.id, run.attempt);
    if (!source || !processExited(Number(source.pid))) {
      this.transition(run, 'queued', now);
      return;
    }

    const generation = String(source.generation);
    // Sibling leases can expire in different sweeps. Retain the evidence after the first recovery.
    const shared = !!this.get('SELECT 1 FROM lease_processes WHERE generation=? AND run_id<>?', generation, run.id)
      || !!this.get('SELECT 1 FROM crash_recoveries WHERE generation=? AND run_id<>?', generation, run.id);
    const previous = this.get(`SELECT count(*) n FROM crash_recoveries
      WHERE run_id=? AND recovered_at>? AND recovered_at<=?`, run.id, now - crashWindowMs, now);
    const count = Number(previous!.n) + 1;
    const quarantine = !shared && count >= 3;
    this.run(`INSERT INTO crash_recoveries
      (run_id,generation,owner,attempt,recovered_at,shared_exit,manual_resume_eligible)
      VALUES (?,?,?,?,?,?,?)`, run.id, generation, String(source.owner), run.attempt, now,
      Number(shared), Number(quarantine));
    if (quarantine) this.transition(run, 'failed', now, 'poison_pill_quarantined');
    else this.transition(run, 'queued', now, null, null, now + 500 * 2 ** Math.min(count - 1, 5));
  }

  // The unresolved edge plus terminal child is the durable, unconsumed notification.
  reconcile() {
    return this.transaction(now => {
      const expired = this.db.prepare(`SELECT id FROM runs r LEFT JOIN leases l ON l.run_id=r.id
        WHERE status='running' AND (l.run_id IS NULL OR l.expires_at<=?) LIMIT 128`).all(now);
      for (const row of expired) this.recover(this.getRun(String(row.id)), now);
      const ready = this.many(DelegationSchema, delegations + ` WHERE resolved_at IS NULL
        AND EXISTS (SELECT 1 FROM runs WHERE id=delegations.parent_run_id AND status='waiting_for_child')
        AND EXISTS (SELECT 1 FROM runs WHERE id=delegations.child_run_id
          AND status IN ('succeeded','failed','cancelled')) LIMIT 128`);
      for (const edge of ready) {
        const parent = this.getRun(edge.parentRunId);
        const child = this.getRun(edge.childRunId);
        this.resolve(parent, edge, now);
        if (child.status === 'succeeded') this.transition(parent, 'queued', now);
        else {
          if (child.errorCode === 'invalid_response')
            this.run('DELETE FROM routine_items WHERE run_id=?', parent.id);
          this.transition(parent, 'failed', now, child.status === 'cancelled' ? 'child_cancelled' : 'child_failed');
        }
      }
      return { recovered: expired.length, consumed: ready.length };
    });
  }

  private cancel(run: Run, now: number): Run {
    if (!canTransition(run.status, 'cancelled')) return run;
    for (const { edge, child } of this.children(run.id)) {
      if (edge.resolvedAt !== null) continue;
      this.cancel(child, now);
      this.resolve(run, edge, now);
    }
    return this.transition(run, 'cancelled', now);
  }

  cancelRun(key: string, input: ApiInput<'cancelRun'>) {
    const value = http.cancelRun.input.parse(input);
    return this.once('cancelRun', key, hash(value), RunSchema, now => this.cancel(this.getRun(value.runId), now));
  }
}
