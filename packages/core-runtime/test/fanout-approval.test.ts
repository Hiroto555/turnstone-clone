import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { operationId, registerMcpWrites } from '../../providers/src/index.js';
import { RuntimeStore, StaleLease, Worker } from '../src/index.js';
import { bot, profile, seed, token } from './fixtures.js';

function pendingSiblings() {
  const path = join(profile(), 'runtime.sqlite');
  const store = new RuntimeStore(path);
  const peer = new RuntimeStore(path);
  onTestFinished(() => { peer.close(); store.close(); });
  const { input, step } = seed(store);
  const root = store.startRun('root', input);
  const children = store.delegate(store.claim('parent')!, [step, { ...step, stepKey: 'review' }]);
  const sibling = peer.claim('peer', children[0]!.id)!;
  return { store, peer, root, sibling, pending: children[1]! };
}

it.each(['failure', 'cancellation'])('fences a pending nested approval after sibling %s before recovery', async cause => {
  const { store, peer, root, sibling, pending } = pendingSiblings();
  const leaf = store.delegate(store.claim('nested', pending.id)!, {
    childBotId: store.createBot('leaf', bot).id, stepKey: 'detail', prompt: 'details',
  });
  const approved: string[] = [];
  const calls: string[] = [];
  const worker = new Worker(store, {
    sweepMs: 60_000,
    approve: async request => {
      // Commit on another connection. It cannot wake this worker until after approval.
      if (cause === 'failure') peer.fail(sibling, 'invalid_response');
      else peer.cancelRun('cancel', { runId: sibling.runId });
      approved.push(request.runId);
      return true;
    },
    providers: [{ id: 'mock', async *stream(input) {
      calls.push(input.runId);
      yield { type: 'done', text: 'too late' };
    } }],
  });
  onTestFinished(() => worker.close());
  await expect.poll(() => store.getRun(root.id).status).toBe('failed');
  expect(approved).toEqual([leaf.id]);
  expect(calls).toEqual([]);
  expect(store.getRun(leaf.id).status).toBe('cancelled');
  expect(store.getRun(pending.id).status).toBe('cancelled');
  expect(store.getRun(root.id).errorCode).toBe(cause === 'failure' ? 'child_failed' : 'child_cancelled');
  expect(store.getThread(root.threadId).messages.map(message => message.role)).toEqual(['user']);
  expect(peer.reconcile()).toEqual({ recovered: 0, consumed: 0 });
  expect(peer.hasOrphans()).toBe(false);
});

it('invalidates a running sibling before it can complete, retry or branch again', () => {
  const { store, peer, root, sibling, pending } = pendingSiblings();
  const lease = store.claim('worker', pending.id)!;
  const childBotId = store.createBot('extra', bot).id;
  expect(store.check(lease).id).toBe(pending.id);
  peer.fail(sibling, 'approval_denied');
  expect(() => store.check(lease)).toThrow(StaleLease);
  expect(() => store.heartbeat(lease)).toThrow(StaleLease);
  expect(() => store.delta(lease, 'late')).toThrow(StaleLease);
  expect(() => store.complete(lease, 'late')).toThrow(StaleLease);
  expect(() => store.retry(lease, 10)).toThrow(StaleLease);
  expect(() => store.delegate(lease, { childBotId, stepKey: 'late', prompt: 'extra' })).toThrow(StaleLease);
  expect(store.reconcile().consumed).toBe(2);
  expect(store.getRun(pending.id).status).toBe('cancelled');
  expect(store.getRun(root.id).errorCode).toBe('child_failed');
});

function mockMcp(store: RuntimeStore, beforeApproval: () => void) {
  const approve = vi.fn(async () => {
    beforeApproval();
    return true;
  });
  const fetch = vi.fn(async () => Response.error());
  const mcp = store.bindOperations(token, registerMcpWrites({
    target: 'calendar', account: 'test', version: 'v1', approve, knownSecrets: () => [],
    tools: [{ name: 'schedule', kind: 'external-write', input: {} }],
    transport: { kind: 'http', endpoint: 'https://example.org/mcp', token: async () => 'mock', fetch },
  }, () => ({ tool: 'schedule', arguments: {} })))!;
  onTestFinished(() => mcp.sandbox.close());
  return { mcp, approve, fetch };
}

it('does not open an MCP session for a child approved after its sibling fails', async () => {
  const { store, peer, sibling, pending, root } = pendingSiblings();
  const { mcp, approve, fetch } = mockMcp(store, () => peer.fail(sibling, 'invalid_response'));
  const worker = new Worker(store, { sweepMs: 60_000 }, mcp);
  onTestFinished(() => worker.close());
  await expect.poll(() => store.getRun(root.id).status).toBe('failed');
  expect(approve).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
  expect(store.getOperation(operationId(pending.id, 'write'))).toBeUndefined();
  expect(store.getRun(pending.id).status).toBe('cancelled');
});

it('revokes a pending MCP grant when a replacement desktop takes over before lease expiry', async () => {
  const path = join(profile(), 'runtime.sqlite');
  const desktop = { mainPid: process.ppid };
  const store = new RuntimeStore(path, undefined, desktop);
  onTestFinished(() => store.close());
  const { input, step } = seed(store);
  store.startRun('parent', input);
  store.delegate(store.claim('parent')!, step);
  const { runId, attempt } = store.claim('child')!;
  const id = operationId(runId, 'write');
  const { mcp, approve, fetch } = mockMcp(store, () => {
    const replacement = new RuntimeStore(path, undefined, desktop);
    replacement.close();
  });
  await expect(mcp.sandbox.approveAndWrite({
    runId, attempt, operationId: id, tool: 'schedule', arguments: {},
  }, new AbortController().signal)).rejects.toThrow();
  expect(approve).toHaveBeenCalledOnce();
  expect(fetch).not.toHaveBeenCalled();
  expect(store.getOperation(id)).toBeUndefined();
  expect(store.getRun(runId)).toMatchObject({ status: 'running', attempt });
});
