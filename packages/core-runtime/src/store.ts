import { operationId, type McpRegistration, type OperationLookup } from '@turnstone/shared/operation-ledger';
import {
  DelegationInputSchema, GenerationDelegationSchema, IdSchema, LeaseSchema, MAX_FANOUT,
  MAX_RETRY_AFTER_MS, RunSchema, canTransition, http,
  type ApiInput, type GenerationDelegation, type Lease, type Run, type RunStatus,
} from '@turnstone/shared';
import { delegations } from './catalog.js';
import { RuntimeError, hash, mask } from './database.js';
import { Services } from './services.js';

export type Step = { stepKey: string; childBotId: string; prompt: string };

const crashWindowMs = 5 * 60_000;
const fanoutInputBytes = 256 * 1024;

// A sibling can fail while this child awaits approval on a different Core.
// Recheck the same path at dispatch and commit, before reconcile cancels the tree.
const liveBranch = `(r.parent_run_id IS NULL OR NOT EXISTS (
  WITH RECURSIVE path(id,parent) AS (
    SELECT r.id,r.parent_run_id UNION SELECT p.id,p.parent_run_id FROM path JOIN runs p ON p.id=path.parent
  )
  SELECT 1 FROM path WHERE parent IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM delegations d JOIN open_fanouts f ON f.parent_run_id=d.parent_run_id
      AND f.generation=d.parent_generation
    WHERE d.child_run_id=path.id AND d.resolved_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM delegations s JOIN runs c ON c.id=s.child_run_id
      WHERE s.parent_run_id=f.parent_run_id AND s.parent_generation=f.generation
        AND c.status IN ('failed','cancelled')))))`;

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
  // Every streamed delta checks this predicate, so compile the recursive query once per store.
  private readonly liveLease = this.db.prepare(`SELECT 1 FROM leases l JOIN runs r
    ON r.id=l.run_id AND r.attempt=l.attempt
    WHERE l.run_id=? AND l.owner=? AND l.attempt=? AND l.expires_at>? AND r.status='running' AND ${liveBranch}`);

  constructor(path: string, leaseMs = 30_000, desktop?: { mainPid: number }) {
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 3 || leaseMs > 2_147_483_647)
      throw new RangeError('invalid_lease');
    super(path, desktop);
    this.leaseMs = leaseMs;
  }

  bindOperations(token: string, registration?: McpRegistration) {
    this.knownSecrets = () => [token, ...(registration?.knownSecrets() ?? [])];
    if (!registration) return;
    // Fence a concurrent cancellation between the sandbox's last check and its INSERT.
    this.db.exec(`CREATE TEMP TRIGGER require_live_attempt BEFORE INSERT ON external_operations
      WHEN NOT EXISTS (SELECT 1 FROM leases l JOIN runs r ON r.id=l.run_id
        WHERE l.run_id=NEW.run_id AND l.attempt=NEW.attempt AND ${liveBranch})
      BEGIN SELECT RAISE(ABORT, 'stale_attempt'); END`);
    const sandbox = registration.sandbox({
      ledger: this.operations, knownSecrets: this.knownSecrets,
      isCurrent: (runId, attempt) => this.transaction(now => this.canClaim() && !!this.get(
        `SELECT 1 FROM leases l JOIN lease_processes p USING(run_id) JOIN runs r ON r.id=l.run_id
         WHERE l.run_id=? AND l.attempt=? AND p.generation=? AND l.expires_at>? AND ${liveBranch}`,
        runId, attempt, this.generation, now), true),
    });
    return { sandbox, planWrite: registration.planWrite };
  }

  getOperation(id: string) { return this.operations.get(id); }

  listUncertainOperations() { return this.operations.uncertain(); }

  async reconcileOperation(id: string, lookup: OperationLookup) {
    const row = this.operations.get(id);
    if (!row) throw new Error('unknown_operation');
    // Never let a concurrent dispatched -> uncertain commit bypass the run fence.
    if (row.state !== 'uncertain') return row;
    if (this.getRun(row.runId).status === 'running') throw new RuntimeError('conflict');
    return this.operations.reconcile(id, lookup);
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
    if (run.status === 'running' && this.operations.unresolved(run.id)) {
      if (status === 'waiting_for_child') throw new RuntimeError('conflict');
      this.operations.recover(run.id, run.attempt);
      if (status !== 'cancelled') {
        status = 'failed';
        result = null;
        errorCode = 'delivery_uncertain';
      }
    }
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
      if (!this.canClaim()) return;
      const row = this.get(`SELECT id, (SELECT count(*)>=2 OR coalesce(max(shared_exit),0)=1
        FROM crash_recoveries c WHERE c.run_id=r.id AND c.recovered_at>? AND c.recovered_at<=?) isolated
        FROM runs r WHERE status='queued' AND available_at<=?
        AND (? IS NULL OR r.id=?)
        AND ${liveBranch}
        AND NOT EXISTS (SELECT 1 FROM fanouts WHERE parent_run_id=r.id AND joined_at IS NULL)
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

  private owned(lease: Lease, now: number, draining = false) {
    // During shutdown still record streaming evidence or release our own unexpired attempt.
    if (!this.canClaim() && !(draining && this.get(
      'SELECT 1 FROM lease_processes WHERE run_id=? AND generation=?', lease.runId, this.generation,
    ))) throw new StaleLease();
    if (!this.liveLease.get(lease.runId, lease.owner, lease.attempt, now)) throw new StaleLease();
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
      const run = this.owned(lease, now, true);
      this.append(run.threadId, run.id, now, { type: 'run.delta', attempt: run.attempt, text: mask(text) });
    });
  }

  complete(lease: Lease, result: string) {
    return this.transaction(now => this.transition(this.owned(lease, now), 'succeeded', now, null, mask(result)));
  }

  fail(lease: Lease, code: string) {
    return this.transaction(now => {
      const run = this.owned(lease, now, code === 'cancelled');
      // Transport cleanup may outlive the deadline after the receipt has committed.
      if ((code === 'timeout' || code === 'delivery_failed') &&
          this.operations.get(operationId(run.id, 'write'))?.state === 'confirmed')
        return this.transition(run, 'succeeded', now, null, 'confirmed');
      return this.transition(run, 'failed', now, IdSchema.parse(code));
    });
  }

  retry(lease: Lease, delayMs = 0) {
    if (!Number.isSafeInteger(delayMs) || delayMs < 0) throw new RuntimeError('invalid_request');
    return this.transaction(now => {
      const run = this.owned(lease, now, delayMs === 0);
      return this.transition(run, 'queued', now, null, null, now + Math.min(delayMs, MAX_RETRY_AFTER_MS));
    });
  }

  children(parentId: string, generation?: number) {
    const edges = generation === undefined
      ? this.many(GenerationDelegationSchema, delegations + ' WHERE parent_run_id=? ORDER BY rowid', parentId)
      : this.many(GenerationDelegationSchema, delegations +
        ' WHERE parent_run_id=? AND parent_generation=? ORDER BY ordinal', parentId, generation);
    return edges.map(edge => ({ edge, child: this.getRun(edge.childRunId) }));
  }

  summaryChildren(parentId: string) {
    const set = this.get(`SELECT generation, batch_key, expected_count, joined_at FROM fanouts
      WHERE parent_run_id=? ORDER BY generation DESC LIMIT 1`, parentId);
    if (!set) return [];
    if (set.joined_at === null) throw new RuntimeError('conflict');
    if (String(set.batch_key).startsWith('legacy:')) return this.children(parentId);
    const children = this.children(parentId, Number(set.generation));
    if (children.length !== set.expected_count) throw new RuntimeError('conflict');
    return children;
  }

  providerAttempt(lease: Lease) {
    const last = this.get(`SELECT parent_attempt FROM fanouts WHERE parent_run_id=? AND joined_at IS NOT NULL
      ORDER BY generation DESC LIMIT 1`, lease.runId);
    return lease.attempt - Number(last?.parent_attempt ?? 0);
  }

  delegate(lease: Lease, input: Step, batchKey?: string): Run;
  delegate(lease: Lease, input: readonly Step[], batchKey?: string): Run[];
  delegate(lease: Lease, input: Step | readonly Step[], batchKey?: string): Run | Run[];
  delegate(lease: Lease, input: Step | readonly Step[], batchKey?: string) {
    const specs = Array.isArray(input) ? input : [input];
    if (!specs.length || specs.length > MAX_FANOUT) throw new RuntimeError('invalid_request');
    const steps = specs.map(step => DelegationInputSchema.parse({ ...step, parentRunId: lease.runId }));
    const keys = steps.map(step => step.stepKey);
    if (new Set(keys).size !== steps.length ||
        steps.reduce((n, step) => n + Buffer.byteLength(mask(step.prompt)), 0) > fanoutInputBytes)
      throw new RuntimeError('invalid_request');
    const key = batchKey === undefined ? 'plan:steps:' + hash(keys.sort()) : 'plan:id:' + IdSchema.parse(batchKey);
    const children = this.transaction(now => {
      const parent = this.owned(lease, now);
      const existing = this.get('SELECT generation FROM fanouts WHERE parent_run_id=? AND batch_key=?', parent.id, key)
        ?? (batchKey === undefined && steps.length === 1 && this.get(`SELECT f.generation FROM fanouts f
          JOIN delegations d ON d.parent_run_id=f.parent_run_id AND d.parent_generation=f.generation
          WHERE f.parent_run_id=? AND f.batch_key LIKE 'legacy:%' AND d.step_key=?`, parent.id, steps[0]!.stepKey));
      if (existing) {
        const previous = this.children(parent.id, Number(existing.generation));
        if (previous.length !== steps.length || previous.some(({ edge, child }, i) => {
          const step = steps[i]!;
          return edge.stepKey !== step.stepKey || child.botId !== step.childBotId || child.prompt !== mask(step.prompt);
        })) throw new RuntimeError('conflict');
        return previous.map(({ child }) => child);
      }
      for (const step of steps) this.bot(step.childBotId);
      let ancestor = parent;
      for (let depth = 1; ; depth++) {
        if (steps.some(step => step.childBotId === ancestor.botId) || depth > 8) throw new RuntimeError('conflict');
        if (!ancestor.parentRunId) break;
        ancestor = this.getRun(ancestor.parentRunId);
      }
      const generation = Number(this.get(`INSERT INTO fanouts(parent_run_id,generation,batch_key,expected_count,parent_attempt)
        SELECT ?, coalesce(max(generation),0)+1, ?, ?, ? FROM fanouts WHERE parent_run_id=? RETURNING generation`,
      parent.id, key, steps.length, parent.attempt, parent.id)!.generation);
      const scheduled = steps.map(({ stepKey, childBotId, prompt }, ordinal) => {
        const child = this.enqueue(parent.threadId, childBotId, { parentId: parent.id }, prompt, now);
        this.run(`INSERT INTO delegations(parent_run_id,parent_generation,step_key,ordinal,child_run_id,created_at)
          VALUES (?,?,?,?,?,?)`, parent.id, generation, stepKey, ordinal, child.id, now);
        this.append(parent.threadId, parent.id, now, { type: 'delegation.created', delegation: {
          parentRunId: parent.id, generation, stepKey, ordinal, childRunId: child.id, createdAt: now, resolvedAt: null,
        } });
        return child;
      });
      const seal = this.run('UPDATE fanouts SET fanout_sealed=1 WHERE parent_run_id=? AND generation=?',
        parent.id, generation);
      if (!seal.changes) throw new RuntimeError('conflict');
      this.transition(parent, 'waiting_for_child', now);
      return scheduled;
    });
    return Array.isArray(input) ? children : children[0]!;
  }

  private resolve(parent: Run, edge: GenerationDelegation, now: number) {
    const change = this.run(`UPDATE delegations SET resolved_at=?
      WHERE parent_run_id=? AND parent_generation=? AND step_key=? AND child_run_id=? AND resolved_at IS NULL`,
    now, parent.id, edge.generation, edge.stepKey, edge.childRunId);
    if (!change.changes) throw new RuntimeError('conflict');
    this.append(parent.threadId, parent.id, now, {
      type: 'delegation.resolved', delegation: { ...edge, resolvedAt: now },
    });
  }

  private recover(run: Run, now: number) {
    if (this.operations.unresolved(run.id)) {
      this.transition(run, 'failed', now, 'delivery_uncertain');
      return;
    }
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
      if (!this.canClaim()) return { recovered: 0, consumed: 0 };
      let recovered = 0;
      // A dead Core can leave a still-unexpired lease. A second live Core is not a crash.
      const writers = this.db.prepare(`SELECT r.id, l.expires_at, p.pid FROM runs r
        LEFT JOIN leases l ON l.run_id=r.id AND l.attempt=r.attempt
        LEFT JOIN lease_processes p ON p.run_id=l.run_id
        WHERE r.status='running' AND EXISTS (SELECT 1 FROM external_operations o
          WHERE o.run_id=r.id AND o.attempt=r.attempt AND o.state IN ('claimed','dispatched','uncertain'))`).all();
      for (const owner of writers) {
        if (owner.pid && Number(owner.expires_at) > now && !processExited(Number(owner.pid))) continue;
        this.transition(this.getRun(String(owner.id)), 'failed', now, 'delivery_uncertain');
        recovered++;
      }
      const expired = this.db.prepare(`SELECT id FROM runs r LEFT JOIN leases l ON l.run_id=r.id
        WHERE status='running' AND (l.run_id IS NULL OR l.expires_at<=?) LIMIT 128`).all(now);
      for (const row of expired) this.recover(this.getRun(String(row.id)), now);
      const ready = this.db.prepare(`SELECT parent_run_id, generation FROM open_fanouts f WHERE EXISTS (
        SELECT 1 FROM delegations d JOIN runs c ON c.id=d.child_run_id
        WHERE d.parent_run_id=f.parent_run_id AND d.parent_generation=f.generation
          AND d.resolved_at IS NULL AND c.status IN ('succeeded','failed','cancelled')) LIMIT 128`).all();
      let consumed = 0;
      for (const set of ready) {
        const parent = this.getRun(String(set.parent_run_id));
        // An earlier failure in this sweep may already have cancelled the subtree.
        if (parent.status === 'waiting_for_child') consumed += this.settle(parent, Number(set.generation), now);
      }
      return { recovered: recovered + expired.length, consumed };
    });
  }

  private settle(parent: Run, generation: number, now: number, cancelling = false) {
    const children = this.children(parent.id, generation);
    const failed = children.find(({ child }) => child.status === 'failed' ||
      (child.status === 'succeeded' && child.result === null))
      ?? children.find(({ child }) => child.status === 'cancelled');
    let consumed = 0;
    for (const { edge, child } of children) {
      if (edge.resolvedAt !== null) continue;
      if (canTransition(child.status, 'cancelled')) {
        if (!cancelling && !failed) continue;
        this.cancel(child, now);
      }
      this.resolve(parent, edge, now);
      consumed++;
    }
    const joined = this.get(`UPDATE fanouts AS f SET joined_at=?
      WHERE parent_run_id=? AND generation=? AND fanout_sealed=1 AND joined_at IS NULL
        AND EXISTS (SELECT 1 FROM open_fanouts o
          WHERE o.parent_run_id=f.parent_run_id AND o.generation=f.generation)
        AND NOT EXISTS (SELECT 1 FROM delegations d LEFT JOIN runs c
          ON c.id=d.child_run_id AND c.parent_run_id=d.parent_run_id
          WHERE d.parent_run_id=f.parent_run_id AND d.parent_generation=f.generation AND
            (d.resolved_at IS NULL OR c.id IS NULL OR c.status NOT IN ('succeeded','failed','cancelled')))
      RETURNING generation`, now, parent.id, generation);
    if (!joined) {
      if (cancelling || failed) throw new RuntimeError('conflict');
      return consumed;
    }
    if (cancelling) this.transition(parent, 'cancelled', now);
    else if (failed) {
      if (failed.child.errorCode === 'invalid_response')
        this.run('DELETE FROM routine_items WHERE run_id=?', parent.id);
      this.transition(parent, 'failed', now, failed.child.status === 'cancelled' ? 'child_cancelled' : 'child_failed');
    } else this.transition(parent, 'queued', now);
    return consumed;
  }

  private cancel(run: Run, now: number): Run {
    if (!canTransition(run.status, 'cancelled')) return run;
    if (run.status === 'waiting_for_child') {
      const set = this.get('SELECT generation FROM open_fanouts WHERE parent_run_id=?', run.id);
      if (!set) throw new RuntimeError('conflict');
      this.settle(run, Number(set.generation), now, true);
      return this.getRun(run.id);
    }
    return this.transition(run, 'cancelled', now);
  }

  cancelRun(key: string, input: ApiInput<'cancelRun'>) {
    const value = http.cancelRun.input.parse(input);
    return this.once('cancelRun', key, hash(value), RunSchema, now => this.cancel(this.getRun(value.runId), now));
  }
}
