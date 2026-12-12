import { describe, expect, onTestFinished, test } from 'vitest';
import type { Lease } from '../../packages/shared/dist/index.js';
import { profile } from './harness.js';
import { inspect } from './probe.js';
import type { Action, Stop } from './runtime.js';
import type { Replay, Subscribe } from './sse.js';

export interface RecoveryTarget {
  crash(dir: string, point: Stop, now: number): Promise<void>;
  boot(dir: string, now: number): Promise<void>;
}

type Result<T> = T | Promise<T>;
export interface WorkerTarget {
  now: number;
  start(id?: string, thread?: string): Result<void>;
  claim(id: string, owner: string): Result<Lease | undefined>;
  delegate(parent: Lease): Result<boolean>;
  cancel(id: string): Result<void>;
  endTurn(parent: Lease): Result<boolean>;
  apply(lease: Lease, action: Action, text?: string): Result<boolean>;
  reconcile(): Result<void>;
  close(): Result<void>;
}

export function recoveryContracts(target: RecoveryTarget, replay: Replay, subscribe: Subscribe) {
  describe('Track 2 / Orca #63517, #63100: deterministic process death', () => {
    test.each(['beforeCommit', 'delegated', 'claimed', 'settled', 'final'] as const)(
      'SIGKILL at %s then two cold starts with no new input', async point => {
        const dir = profile();
        await target.crash(dir, point, 1_000);
        const before = inspect(dir);
        expect(before.wal).toEqual([{ journal_mode: 'wal' }]);
        expect(before.integrity).toEqual([{ integrity_check: 'ok' }]);
        expect(before.foreignKeys).toEqual([]);
        const [parent, child] = before.runs;
        const states = {
          beforeCommit: ['running'], delegated: ['waiting_for_child', 'queued'],
          claimed: ['waiting_for_child', 'running'], settled: ['waiting_for_child', 'succeeded'],
          final: ['succeeded', 'succeeded'],
        };
        expect(before.runs.map(r => r.status)).toEqual(states[point]);
        const count = point === 'beforeCommit' ? 0 : 1;
        expect(before.delegations).toHaveLength(count);
        expect(before.events.filter(e => e.type === 'delegation.created')).toHaveLength(count);
        expect(before.messages.filter(m => m.role === 'assistant')).toHaveLength(Number(point === 'final'));
        if (child) {
          expect(before.delegations[0]).toMatchObject({ parent: parent!.id, child: child.id });
          expect(child.attempt).toBe(point === 'delegated' ? 0 : 1);
        }
        if (point === 'claimed' || point === 'beforeCommit') {
          expect(before.leases).toHaveLength(1);
          await target.boot(dir, before.leases[0]!.expiresAt - 1);
          expect(inspect(dir)).toEqual(before);
        }

        await target.boot(dir, 2_000);
        const after = inspect(dir);
        expect(after.integrity).toEqual([{ integrity_check: 'ok' }]);
        expect(after.foreignKeys).toEqual([]);
        expect(after.runs).toMatchObject([
          { id: parent!.id, status: 'succeeded', result: 'summary: review #42' },
          { parent: parent!.id, status: 'succeeded', result: 'review #42', attempt: point === 'claimed' ? 2 : 1 },
        ]);
        if (child) expect(after.runs[1]!.id).toBe(child.id);
        expect(after.leases).toEqual([]);
        expect(after.delegations).toEqual([
          { parent: parent!.id, child: after.runs[1]!.id, resolved: expect.any(Number) },
        ]);
        expect(after.events.slice(0, before.events.length)).toEqual(before.events);
        for (const type of ['delegation.created', 'delegation.resolved']) {
          expect(after.events.filter(e => e.type === type)).toHaveLength(1);
        }
        const messages = after.messages.filter(m => m.role === 'assistant');
        expect(messages).toMatchObject([{ runId: parent!.id, content: 'summary: review #42' }]);
        const delivered = after.events.flatMap(e =>
          e.type === 'message.created' && e.message.role === 'assistant' ? [e.message] : []);
        expect(delivered).toEqual(messages);
        const rendered: typeof after.events = [];
        const thread = messages[0]!.threadId;
        const client = subscribe(thread, event => rendered.push(event));
        await client.consume(replay(dir, thread, client.headers()));
        expect(rendered).toEqual(after.events);
        expect(after.events.filter(e => e.type === 'run.status' && e.status === 'succeeded')).toHaveLength(2);
        expect(after.events.filter(e => e.type === 'run.status' && e.status === 'failed')).toEqual([]);
        await target.boot(dir, 3_000);
        await client.consume(replay(dir, thread, client.headers()));
        expect(rendered).toEqual(after.events);
        expect(inspect(dir)).toEqual(after);
      },
    );
  });
}

export function workerContracts(open: (dir: string) => Result<WorkerTarget>) {
  describe('Track 2 / suspension and fencing', () => {
    test.each(['working', 'settled', 'consumed'] as const)(
      'Orca #59210: parent turn closes while child is %s', async point => {
        const dir = profile();
        let worker = await open(dir);
        onTestFinished(() => worker.close());
        await worker.start();
        const parent = (await worker.claim('parent', 'p'))!;
        expect(await worker.delegate(parent)).toBe(true);
        const id = String(inspect(dir).delegations[0]!.child);
        const child = (await worker.claim(id, 'c'))!;
        if (point !== 'working') expect(await worker.apply(child, 'finish')).toBe(true);
        if (point === 'consumed') await worker.reconcile();
        await worker.close();
        worker = await open(dir);
        await worker.start('unrelated');
        const other = (await worker.claim('unrelated', 'q'))!;
        expect(await worker.apply(other, 'finish', 'unrelated answer')).toBe(true);
        const before = inspect(dir);
        expect(await worker.endTurn(parent)).toBe(false);
        expect(inspect(dir)).toEqual(before);
        expect(before.runs[0]!.status).toBe(point === 'consumed' ? 'queued' : 'waiting_for_child');
        expect(before.leases.some(l => l.runId === parent.runId)).toBe(false);
        if (point === 'working') {
          for (let i = 0; i < 5; i++) {
            worker.now += 50;
            expect(await worker.apply(child, 'heartbeat')).toBe(true);
            await worker.reconcile();
            expect(inspect(dir).runs[0]!.status).toBe('waiting_for_child');
          }
          expect(await worker.apply(child, 'finish')).toBe(true);
        }
        await worker.reconcile();
        await worker.reconcile();
        expect(await worker.apply(child, 'finish')).toBe(false);
        const resumed = (await worker.claim('parent', 'next'))!;
        expect(await worker.apply(resumed, 'finish', 'parent answer')).toBe(true);
        const after = inspect(dir);
        expect(after.runs.map(r => r.status)).toEqual(['succeeded', 'succeeded', 'succeeded']);
        expect(after.messages.map(m => m.content)).toEqual(['unrelated answer', 'parent answer']);
        expect(after.delegations).toHaveLength(1);
        expect(after.events.filter(e => e.type === 'delegation.resolved')).toHaveLength(1);
        expect(after.events.filter(e => e.type === 'run.status' && e.status === 'failed')).toEqual([]);
      },
    );

    test('Codync #949: cancel after claim fences both late completion and retry', async () => {
      const dir = profile();
      const worker = await open(dir);
      onTestFinished(() => worker.close());
      await worker.start();
      const parent = (await worker.claim('parent', 'p'))!;
      expect(await worker.delegate(parent)).toBe(true);
      const id = String(inspect(dir).delegations[0]!.child);
      const child = (await worker.claim(id, 'c'))!;
      await worker.cancel(parent.runId);
      const before = inspect(dir);
      expect(before.runs.map(r => r.status)).toEqual(['cancelled', 'cancelled']);
      expect(before.leases).toEqual([]);
      expect(before.delegations[0]!.resolved).toEqual(expect.any(Number));
      await worker.cancel(parent.runId);
      expect(await worker.apply(child, 'finish')).toBe(false);
      await worker.reconcile();
      expect(await worker.claim(id, 'retry')).toBeUndefined();
      expect(inspect(dir)).toEqual(before);
    });

    test('terminal child failure really does close the wait once', async () => {
      const dir = profile();
      const worker = await open(dir);
      onTestFinished(() => worker.close());
      await worker.start();
      await worker.delegate((await worker.claim('parent', 'p'))!);
      const child = (await worker.claim(String(inspect(dir).delegations[0]!.child), 'c'))!;
      expect(await worker.apply(child, 'fail')).toBe(true);
      await worker.reconcile();
      await worker.reconcile();
      const after = inspect(dir);
      expect(after.runs[0]).toMatchObject({ status: 'failed', error: expect.any(String) });
      expect(after.delegations[0]!.resolved).toEqual(expect.any(Number));
      expect(after.messages).toEqual([]);
      expect(after.events.filter(e => e.type === 'run.status' && e.status === 'failed' &&
        e.runId === 'parent')).toHaveLength(1);
    });

    test('expiry boundary, competing reclaim, owner and generation fencing', async () => {
      const dir = profile();
      const worker = await open(dir);
      onTestFinished(() => worker.close());
      await worker.start();
      const stale = (await worker.claim('parent', 'A'))!;
      worker.now = stale.expiresAt - 1;
      await worker.reconcile();
      expect(await worker.claim('parent', 'B')).toBeUndefined();
      worker.now++;
      expect(await worker.apply(stale, 'heartbeat')).toBe(false);
      await worker.reconcile();
      const rival = await open(dir);
      onTestFinished(() => rival.close());
      rival.now = worker.now;
      const winners = (await Promise.all([worker.claim('parent', 'B'), rival.claim('parent', 'C')]))
        .filter(l => l !== undefined);
      expect(winners).toHaveLength(1);
      const winner = winners[0]!;
      expect(winner.attempt).toBe(stale.attempt + 1);
      const before = inspect(dir);
      for (const bad of [stale, { ...winner, owner: stale.owner }, { ...winner, attempt: stale.attempt }]) {
        for (const action of ['heartbeat', 'release', 'finish', 'delta', 'fail'] as const) {
          expect(await worker.apply(bad, action, 'stale')).toBe(false);
        }
        expect(await worker.delegate(bad)).toBe(false);
      }
      expect(inspect(dir)).toEqual(before);
      expect(await worker.apply(winner, 'finish', 'fresh')).toBe(true);
      expect(inspect(dir).messages.map(m => m.content)).toEqual(['fresh']);
    });
  });
}
