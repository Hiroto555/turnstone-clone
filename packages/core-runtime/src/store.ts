import {
  DelegationInputSchema, DelegationSchema, IdSchema, LeaseSchema, RunSchema, canTransition, http,
  type ApiInput, type Delegation, type Lease, type Run, type RunStatus,
} from '@turnstone/shared';
import { delegations } from './catalog.js';
import { RuntimeError, hash, mask } from './database.js';
import { Services } from './services.js';

export type Step = { stepKey: string; childBotId: string; prompt: string };

export class StaleLease extends RuntimeError {
  constructor() {
    super('conflict');
  }
}

export class RuntimeStore extends Services {
  readonly leaseMs: number;

  constructor(path: string, leaseMs = 30_000) {
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 3 || leaseMs > 2_147_483_647)
      throw new RangeError('invalid_lease');
    super(path);
    this.leaseMs = leaseMs;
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
      const row = this.get(`SELECT id FROM runs r WHERE status='queued' AND available_at<=?
        AND (? IS NULL OR r.id=?)
        AND (parent_run_id IS NULL OR EXISTS (
          SELECT 1 FROM delegations d JOIN runs p ON p.id=d.parent_run_id
          WHERE d.child_run_id=r.id AND d.resolved_at IS NULL AND p.status='waiting_for_child'))
        AND NOT EXISTS (SELECT 1 FROM delegations WHERE parent_run_id=r.id AND resolved_at IS NULL)
        ORDER BY available_at,rowid LIMIT 1`, now, runId ?? null, runId ?? null);
      if (!row) return;
      const run = this.transition(this.getRun(String(row.id)), 'running', now);
      const lease = LeaseSchema.parse({ runId: run.id, owner, attempt: run.attempt,
        heartbeatAt: now, expiresAt: now + this.leaseMs });
      this.run('INSERT INTO leases VALUES (?,?,?,?,?)', run.id, owner, run.attempt, now, lease.expiresAt);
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
      this.transition(this.owned(lease, now), 'queued', now, null, null, now + delayMs));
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

  // The unresolved edge plus terminal child is the durable, unconsumed notification.
  reconcile() {
    return this.transaction(now => {
      const expired = this.db.prepare(`SELECT id FROM runs r LEFT JOIN leases l ON l.run_id=r.id
        WHERE status='running' AND (l.run_id IS NULL OR l.expires_at<=?) LIMIT 128`).all(now);
      for (const row of expired) this.transition(this.getRun(String(row.id)), 'queued', now);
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
