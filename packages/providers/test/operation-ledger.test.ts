import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OperationLedger, operationId, type OperationOutcome } from '../src/index.js';

const input = {
  operationId: operationId('message-1', 'slot-1'), runId: 'run-1', attempt: 1,
  target: 'calendar', inputHash: 'a'.repeat(64),
};
const confirmed = { state: 'confirmed', externalRef: 'event-7' } as const;
let dir: string;
let path: string;
const connections: OperationLedger[] = [];
function open() {
  const db = new OperationLedger(path, () => ['vault-canary']);
  connections.push(db);
  return db;
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'turnstone-ledger-'));
  path = join(dir, 'operations.sqlite');
});
afterEach(() => {
  for (const db of connections.splice(0)) db.close();
  rmSync(dir, { recursive: true, force: true });
});

it('commits a single-use claim and separates a new intent from an attempt or changed arguments', async () => {
  const first = open();
  const claim = first.claim(input)!;
  const second = open();
  expect(second.get(input.operationId)).toMatchObject({ ...input, state: 'claimed' });
  expect(second.claim({ ...input, runId: 'sibling', attempt: 2 })).toBeUndefined();
  expect(() => second.claim({ ...input, target: 'other' })).toThrow('operation_conflict');
  expect(() => second.claim({ ...input, inputHash: 'b'.repeat(64) })).toThrow('operation_conflict');
  const next = { ...input, operationId: operationId('message-2', 'slot-1') };
  expect(() => second.claim(next)).toThrow('unresolved_effect');
  const send = vi.fn(async () => confirmed);
  await Promise.all([claim.dispatch(send), claim.dispatch(send)]);
  expect(send).toHaveBeenCalledTimes(1);
  expect(second.get(input.operationId)).toMatchObject(confirmed);
  expect(second.claim(next)).toBeDefined();
  expect(second.claim({ ...input, attempt: 3 })).toBeUndefined();
});

it('fences only the abandoned attempt and ignores late dispatch and reconciliation responses', async () => {
  const db = open();
  const other = open();
  const claim = db.claim(input)!;
  let finish!: (result: OperationOutcome) => void;
  const pending = claim.dispatch(() => new Promise(resolve => { finish = resolve; }));
  expect(other.inFlight()).toEqual([{ runId: input.runId, attempt: 1 }]);
  expect(other.recover(input.runId, 2)).toBe(0);
  expect(other.get(input.operationId)?.state).toBe('dispatched');
  expect(other.recover(input.runId, 1)).toBe(1);
  expect(other.inFlight()).toEqual([]);
  finish(confirmed);
  expect((await pending).state).toBe('uncertain');
  for (const lookup of [async () => { throw Error('disconnected'); }, async () => ({ state: 'uncertain' } as const)]) {
    expect((await db.reconcile(input.operationId, lookup)).state).toBe('uncertain');
  }
  expect(() => db.claim({ ...input, operationId: 'replacement' })).toThrow('unresolved_effect');
  const stale = db.reconcile(input.operationId, () => new Promise(resolve => { finish = resolve; }));
  expect((await other.reconcile(input.operationId, async () => ({ state: 'failed' }))).state).toBe('failed');
  finish(confirmed);
  expect((await stale).state).toBe('failed');
  expect(db.claim(input)).toBeUndefined();
});

it('rejects credentials in identifiers and never persists raw outcomes or diagnostic errors', async () => {
  const db = open();
  for (const id of ['vault-canary', 'Bearer xyz', 'ghp_test', 'https://private/?token=x']) {
    expect(() => db.claim({ ...input, target: id })).toThrow('invalid_operation');
  }
  const result = await db.claim(input)!.dispatch(async () => ({ ...confirmed, externalRef: 'vault-canary' }));
  expect(result).toMatchObject({ state: 'uncertain', externalRef: null });
  await db.reconcile(input.operationId, async () => { throw Error('vault-canary'); });
  const inspect = new DatabaseSync(path);
  expect(inspect.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal');
  expect(inspect.prepare('PRAGMA table_info(external_operations)').all().map(r => r.name)).toEqual([
    'operation_id', 'run_id', 'attempt', 'target', 'input_hash', 'state', 'external_ref', 'created_at', 'updated_at',
  ]);
  inspect.close();
  for (const file of [path, path + '-wal']) expect(readFileSync(file).includes('vault-canary')).toBe(false);
});

// The actual ledger runs in a disposable Node 22 process. The parent is a separate,
// deliberately non-idempotent service and does not send a response until it records the effect.
async function service(boundary: string, workers = 1) {
  const log = join(dir, 'accepted');
  appendFileSync(log, '');
  const server = createServer((_request, response) => {
    appendFileSync(log, '1', { flush: true });
    response.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('no_address');
    const source = `
      import { OperationLedger } from '${new URL('../src/operation-ledger.ts', import.meta.url).href}';
      const db = new OperationLedger(${JSON.stringify(path)});
      const stop = name => { if (name === ${JSON.stringify(boundary)}) process.kill(process.pid, 'SIGKILL'); };
      stop('before');
      const claim = db.claim(${JSON.stringify(input)});
      stop('claimed');
      await claim?.dispatch(async () => {
        await fetch('http://127.0.0.1:${address.port}', { method: 'POST' });
        stop('accepted');
        return ${JSON.stringify(confirmed)};
      });
      stop('committed');
      db.close();
    `;
    const exits = await Promise.all(Array.from({ length: workers }, async () => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', source], {
        stdio: ['ignore', 'ignore', 'inherit'], timeout: 5_000,
      });
      return once(child, 'exit');
    }));
    for (const exit of exits) expect(exit).toEqual(workers === 1 ? [null, 'SIGKILL'] : [0, null]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
  return () => readFileSync(log, 'utf8').length;
}

it('allows exactly one external dispatch from two Node processes', async () => {
  const count = await service('race', 2);
  expect(count()).toBe(1);
  expect(open().get(input.operationId)).toMatchObject(confirmed);
});

it.each(['initialization', 'claim'])('waits out a competing WAL writer during %s without replay', async phase => {
  const log = join(dir, 'accepted');
  const ready = phase === 'claim' ? open() : undefined;
  // Hold the write lock in another process: a timer in this process cannot
  // release it while DatabaseSync is waiting. Both sides then race the same ID.
  const source = `
    import { appendFileSync } from 'node:fs';
    import { DatabaseSync } from 'node:sqlite';
    import { setTimeout as delay } from 'node:timers/promises';
    import { OperationLedger } from '${new URL('../src/operation-ledger.ts', import.meta.url).href}';
    const path = ${JSON.stringify(path)};
    const owner = new DatabaseSync(path);
    owner.exec('PRAGMA journal_mode=WAL; BEGIN IMMEDIATE');
    process.stdout.write('locked');
    await delay(350);
    owner.exec('COMMIT');
    const db = new OperationLedger(path);
    const claim = db.claim(${JSON.stringify(input)});
    if (claim) appendFileSync(${JSON.stringify(log)}, 'claimed;');
    await claim?.dispatch(async () => {
      appendFileSync(${JSON.stringify(log)}, 'sent;');
      return ${JSON.stringify(confirmed)};
    });
    db.close();
    owner.close();
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', source], {
    stdio: ['ignore', 'pipe', 'inherit'], timeout: 5_000,
  });
  const exit = once(child, 'exit');
  try {
    const [locked] = await Promise.race([once(child.stdout, 'data'), exit]);
    expect(locked).toEqual(Buffer.from('locked'));
    const db = ready ?? open();
    const claim = db.claim(input);
    if (claim) appendFileSync(log, 'claimed;');
    await claim?.dispatch(async () => {
      appendFileSync(log, 'sent;');
      return confirmed;
    });
    expect(await exit).toEqual([0, null]);
    expect(readFileSync(log, 'utf8')).toBe('claimed;sent;');
    expect(db.get(input.operationId)).toMatchObject(confirmed);
  } finally {
    if (child.exitCode === null) child.kill();
    await exit;
  }
});

it('preserves the host writer timeout and grants no claim on exhausted contention', () => {
  const db = new DatabaseSync(path);
  const owner = new DatabaseSync(path);
  try {
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5');
    const ledger = new OperationLedger(db);
    owner.exec('BEGIN IMMEDIATE');
    expect(() => ledger.claim(input)).toThrow(expect.objectContaining({ errcode: 5 }));
    owner.exec('COMMIT');
    expect(ledger.get(input.operationId)).toBeUndefined();
    ledger.close();
    expect(db.prepare('PRAGMA busy_timeout').get()?.timeout).toBe(5);
    expect(db.isTransaction).toBe(false);
  } finally {
    owner.close();
    db.close();
  }
});

it.skipIf(process.platform === 'win32').each([
  ['before', undefined, 0], ['claimed', 'uncertain', 0],
  ['accepted', 'uncertain', 1], ['committed', 'confirmed', 1],
] as const)('survives SIGKILL at %s and two recoveries without resending', async (boundary, state, effects) => {
  const count = await service(boundary);
  for (const attempt of [2, 3]) {
    const db = new OperationLedger(path);
    try {
      for (const owner of db.inFlight()) db.recover(owner.runId, owner.attempt);
      expect(db.get(input.operationId)?.state).toBe(state);
      // No pre-claim permission survives a restart; all existing claims are single-use.
      if (state) expect(db.claim({ ...input, attempt })).toBeUndefined();
      if (state === 'confirmed') expect(db.get(input.operationId)).toMatchObject(confirmed);
      expect(count()).toBe(effects);
    } finally {
      db.close();
    }
  }
  if (boundary === 'accepted') {
    const db = open();
    const lookup = vi.fn(async () => confirmed);
    for (let i = 0; i < 2; i++) expect(await db.reconcile(input.operationId, lookup)).toMatchObject(confirmed);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(count()).toBe(1);
  }
});
