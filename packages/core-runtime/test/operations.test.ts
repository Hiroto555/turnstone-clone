import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { OperationLedger, operationId, registerMcpWrites, type McpOptions } from '../../providers/src/index.js';
import { RuntimeStore, startRuntime } from '../src/index.js';
import { database, profile, seed, serve, token } from './fixtures.js';

const secret = 'vault-canary';
const receipt = { state: 'confirmed', externalRef: 'event-7' } as const;

function registration(reply: () => Promise<unknown>, approve: McpOptions['approve'] = async () => true,
  cleanup?: () => Promise<Response>) {
  return registerMcpWrites({
    knownSecrets: () => [secret],
    approve, target: 'calendar', account: 'test', version: 'v1',
    tools: [{ name: 'schedule', kind: 'external-write', input: { title: 'text' } }],
    transport: {
      kind: 'http', endpoint: 'https://example.org/mcp', token: async () => secret,
      async fetch(_, init) {
        if (init.method === 'DELETE' && cleanup) return cleanup();
        const { method, id } = await new Response(init.body).json();
        if (method === 'initialize') return Response.json({ jsonrpc: '2.0', id,
          result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } } },
        cleanup ? { headers: { 'Mcp-Session-Id': 'session' } } : {});
        if (method === 'notifications/initialized') return new Response(null, { status: 202 });
        return Response.json({ jsonrpc: '2.0', id, result: await reply() });
      },
    },
  }, () => ({ tool: 'schedule', arguments: { title: 'private-title' } }));
}

it('requires a live attempt and one-shot approval, not just an authorized model', async () => {
  const approve = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const send = vi.fn(async () => ({ content: [{ text: secret }],
    structuredContent: { externalRef: receipt.externalRef } }));
  const { store, dataDir } = await serve({ mcp: registration(send, approve), approve: async () => true });
  const { input } = seed(store);
  const denied = store.startRun('deny', input);
  await expect.poll(() => store.getRun(denied.id).status).toBe('failed');
  expect(send).not.toHaveBeenCalled();
  expect(store.getOperation(operationId(denied.id, 'write'))).toBeUndefined();
  const run = store.startRun('allow', input);
  await expect.poll(() => store.getRun(run.id).status).toBe('succeeded');
  const id = operationId(run.id, 'write');
  expect(approve.mock.calls[1]![0]).toMatchObject({ runId: run.id, attempt: 1, operationId: id });
  expect(store.getOperation(id)).toMatchObject(receipt);
  expect(store.listUncertainOperations()).toEqual([]);
  expect(send).toHaveBeenCalledTimes(1);
  for (const suffix of ['', '-wal']) {
    const bytes = readFileSync(join(dataDir, 'runtime.sqlite' + suffix));
    for (const canary of [secret, token, 'private-title']) expect(bytes.includes(canary)).toBe(false);
  }
});

it('reschedules excess writes before approval when all sandbox slots are busy', async () => {
  let release!: (result: boolean) => void;
  const gate = new Promise<boolean>(resolve => { release = resolve; });
  const approve = vi.fn(() => gate);
  const send = vi.fn(async () => ({ content: [], structuredContent: { externalRef: receipt.externalRef } }));
  const mcp = registration(send, approve);
  mcp.planWrite = run => ({ tool: 'schedule', arguments: { title: run.id } });
  const { store } = await serve({ mcp, concurrency: 9 });
  const { input } = seed(store);
  const runs = Array.from({ length: 9 }, (_, i) => store.startRun('write-' + i, input));
  const last = runs.at(-1)!;
  await expect.poll(() => approve.mock.calls.length).toBe(8);
  expect(store.getRun(last.id)).toMatchObject({ status: 'queued' });
  expect(store.getOperation(operationId(last.id, 'write'))).toBeUndefined();
  release(true);
  await expect.poll(() => runs.every(run => store.getRun(run.id).status === 'succeeded')).toBe(true);
  expect(send).toHaveBeenCalledTimes(9);
  expect(approve).toHaveBeenCalledTimes(9);
});

it('keeps a committed receipt successful when the deadline interrupts MCP cleanup', async () => {
  const send = vi.fn(async () => ({ content: [], structuredContent: { externalRef: receipt.externalRef } }));
  const cleanup = vi.fn(() => new Promise<Response>(() => {}));
  const { store } = await serve({ mcp: registration(send, undefined, cleanup), requestTimeoutMs: 500 });
  const run = store.startRun('write', seed(store).input);
  await expect.poll(() => cleanup.mock.calls.length).toBe(1);
  expect(store.getOperation(operationId(run.id, 'write'))).toMatchObject(receipt);
  await expect.poll(() => store.getRun(run.id).status).toBe('succeeded');
  expect(store.getRun(run.id)).toMatchObject({ attempt: 1, result: 'confirmed', errorCode: null });
  expect(send).toHaveBeenCalledTimes(1);
});

it('retains recovery evidence when another Core loses the receipt just after the first read', async () => {
  class Observer extends RuntimeStore {
    pauseAfterFirstRead(id: string) {
      // Resume the synchronous reader with its actual snapshot. All later reads see live commits.
      const snapshot = this.operations.get(id)!;
      expect(snapshot.state).toBe('dispatched');
      vi.spyOn(this.operations, 'get').mockReturnValueOnce(snapshot);
    }
  }
  let loseReceipt!: () => void;
  const reply = new Promise<never>((_, reject) => { loseReceipt = () => reject(new Error('lost')); });
  let finish!: (response: Response) => void;
  const cleanup = new Promise<Response>(resolve => { finish = resolve; });
  const send = vi.fn(() => reply);
  const { store, dataDir } = await serve({ mcp: registration(send, undefined, () => cleanup) });
  const run = store.startRun('write', seed(store).input);
  const id = operationId(run.id, 'write');
  await expect.poll(() => send.mock.calls.length).toBe(1);
  const observer = new Observer(join(dataDir, 'runtime.sqlite'));
  const other = await startRuntime({ dataDir, token, openStore: () => observer });
  try {
    observer.pauseAfterFirstRead(id);
    loseReceipt();
    await expect.poll(() => store.getOperation(id)?.state).toBe('uncertain');
    const lookup = vi.fn(async () => receipt);
    const observed = await observer.reconcileOperation(id, lookup);
    expect(lookup).not.toHaveBeenCalled();
    expect(observed.state).toBe('dispatched');
    expect(observer.getRun(run.id).status).toBe('running');
    expect(observer.getOperation(id)).toMatchObject({ state: 'uncertain', externalRef: null });
    await expect(observer.reconcileOperation(id, lookup)).rejects.toThrow('conflict');
    expect(lookup).not.toHaveBeenCalled();
    finish(new Response(null, { status: 204 }));
    await expect.poll(() => observer.getRun(run.id).errorCode).toBe('delivery_uncertain');
    expect(await observer.reconcileOperation(id, lookup)).toMatchObject(receipt);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(store.getRun(run.id)).toMatchObject({ status: 'failed', attempt: 1 });
    expect(send).toHaveBeenCalledTimes(1);
  } finally {
    finish(new Response(null, { status: 204 }));
    await other.close();
  }
});

it('fences a lost owner between uncertain settlement and run completion before allowing lookup', async () => {
  const dataDir = profile();
  const path = join(dataDir, 'runtime.sqlite');
  const store = new RuntimeStore(path);
  const run = store.startRun('write', seed(store).input);
  const { attempt } = store.claim('owner')!;
  const id = operationId(run.id, 'write');
  const ledger = new OperationLedger(path);
  const claim = ledger.claim({ operationId: id, runId: run.id, attempt, inputHash: 'a'.repeat(64), target: 'calendar' });
  await claim!.dispatch(async () => ({ state: 'uncertain' }));
  ledger.close();
  const lookup = vi.fn(async () => receipt);
  await expect(store.reconcileOperation(id, lookup)).rejects.toThrow('conflict');
  expect(lookup).not.toHaveBeenCalled();
  store.close(); // Owner gone but the lease has not expired.
  const next = await startRuntime({ token, dataDir });
  try {
    expect(next.store.getRun(run.id)).toMatchObject({ status: 'failed', errorCode: 'delivery_uncertain' });
    expect(await next.store.reconcileOperation(id, lookup)).toMatchObject(receipt);
    expect(next.store.reconcile().recovered).toBe(0);
    expect(next.store.claim('retry')).toBeUndefined();
    expect(next.store.getRun(run.id)).toMatchObject({ status: 'failed', attempt });
  } finally { await next.close(); }
});

it('leaves a lost receipt uncertain until a definitive lookup, even without an MCP registration', async () => {
  const send = vi.fn(async () => { throw new Error(secret); });
  const { store, dataDir, close } = await serve({ mcp: registration(send) });
  const run = store.startRun('write', seed(store).input);
  const id = operationId(run.id, 'write');
  await expect.poll(() => store.getRun(run.id).errorCode).toBe('delivery_uncertain');
  await close();
  const next = await startRuntime({ token, dataDir });
  try {
    const pending = next.store.getOperation(id);
    expect(pending).toMatchObject({ state: 'uncertain', externalRef: null });
    expect(await next.store.reconcileOperation(id, async () => { throw new Error(secret); })).toEqual(pending);
    expect(await next.store.reconcileOperation(id, async () => receipt)).toMatchObject(receipt);
    expect(next.store.getRun(run.id)).toMatchObject({ status: 'failed', attempt: 1 });
    expect(send).toHaveBeenCalledTimes(1);
  } finally { await next.close(); }
});

it('does not fence a live owner, then fences cancelled I/O and rejects unsafe reconciliation', async () => {
  const send = vi.fn(() => new Promise<Response>(() => {}));
  const { store, dataDir } = await serve({ mcp: registration(send) });
  const { input } = seed(store);
  const run = store.startRun('write', input);
  const id = operationId(run.id, 'write');
  await expect.poll(() => send.mock.calls.length).toBe(1);
  const other = await startRuntime({ dataDir, token });
  try {
    expect(other.store.getOperation(id)?.state).toBe('dispatched');
    const lookup = vi.fn(async () => receipt);
    expect(await other.store.reconcileOperation(id, lookup)).toMatchObject({ state: 'dispatched' });
    expect(lookup).not.toHaveBeenCalled();
    expect(other.store.getRun(run.id).status).toBe('running');
  } finally { await other.close(); }
  store.cancelRun('stop', { runId: run.id });
  expect(store.getRun(run.id).status).toBe('cancelled');
  expect(store.listUncertainOperations()).toMatchObject([{ operationId: id, externalRef: null }]);
  for (const externalRef of [secret, token]) {
    const row = await store.reconcileOperation(id, async () => ({ state: 'confirmed', externalRef }));
    expect(row).toMatchObject({ state: 'uncertain', externalRef: null });
  }
  const failed = await store.reconcileOperation(id, async () => ({ state: 'failed' }));
  expect(failed.state).toBe('failed');
  const stale = vi.fn(async () => receipt);
  expect(await store.reconcileOperation(id, stale)).toEqual(failed);
  expect(stale).not.toHaveBeenCalled();
  expect(store.getRun(run.id).status).toBe('cancelled');
  expect(send).toHaveBeenCalledTimes(1);
});

it.each(['shutdown', 'expiry'] as const)('never retries a dispatched write on %s', async mode => {
  const send = vi.fn(() => new Promise<Response>(() => {}));
  const { store, dataDir, close } = await serve({ mcp: registration(send) });
  const run = store.startRun('write', seed(store).input);
  await expect.poll(() => send.mock.calls.length).toBe(1);
  if (mode === 'expiry') {
    database(dataDir).exec('UPDATE leases SET heartbeat_at=0, expires_at=1');
    store.reconcile();
  }
  await close();
  const next = await startRuntime({ token, dataDir });
  try {
    expect(next.store.getRun(run.id)).toMatchObject({ status: 'failed', attempt: 1, errorCode: 'delivery_uncertain' });
    expect(next.store.listUncertainOperations()).toMatchObject([{ runId: run.id }]);
    expect(next.store.claim('retry')).toBeUndefined();
  } finally { await next.close(); }
});
