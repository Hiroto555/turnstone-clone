import { randomUUID } from 'node:crypto';
import type { ProviderRequest } from '@turnstone/shared';
import { hash } from './database.js';

export type ApprovalRequest = Readonly<{
  id: string;
  runId: string;
  attempt: number;
  action: string;
  inputHash: string;
  schedule: 'saved' | 'none';
}>;

export type Approver = (request: ApprovalRequest, signal: AbortSignal) => Promise<boolean>;

// This capability is deliberately ephemeral: neither a restart nor a retry inherits approval.
export class ApprovalGate {
  readonly request: ApprovalRequest;
  private status: 'pending' | 'approved' | 'denied' | 'consumed' = 'pending';

  constructor(runId: string, attempt: number, action: string, input: ProviderRequest, scheduled: boolean) {
    if (input.runId !== runId) throw new Error('approval_run_mismatch');
    this.request = Object.freeze({
      id: randomUUID(), runId, attempt, action, inputHash: hash(input), schedule: scheduled ? 'saved' : 'none',
    });
  }

  get state() {
    return this.status;
  }

  decide(id: string, approved: boolean) {
    if (id !== this.request.id || this.status !== 'pending') return false;
    this.status = approved === true ? 'approved' : 'denied';
    return true;
  }

  consume(input: ProviderRequest) {
    if (this.status !== 'approved' || this.request.inputHash !== hash(input)) return false;
    this.status = 'consumed';
    return true;
  }
}
