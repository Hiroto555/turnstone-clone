import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { eventSubscription, RuntimeStore, startRuntime } from '@turnstone/core-runtime';
import { killAt, profile } from './harness.js';
import { inspect } from './probe.js';
import { httpReplay, openWorker } from './live-runtime.js';
import { recoveryContracts, workerContracts } from './runtime.contract.js';
import { sseContracts } from './sse.contract.js';

workerContracts(openWorker);
sseContracts(openWorker, httpReplay, eventSubscription);
const worker = new URL('./runtime-child.ts', import.meta.url);
recoveryContracts({
  crash: (dataDir, point, now) => killAt(worker, { dataDir, now }, point),
  async boot(dataDir, now) {
    const child = fork(worker, { execArgv: [], timeout: 10_000, killSignal: 'SIGKILL' });
    const closed = once(child, 'close');
    child.send({ type: 'start', dataDir, now });
    const [code, signal] = await closed;
    if (code !== 0) throw new Error('Startup failed: ' + (signal ?? code));
  },
}, httpReplay, eventSubscription);

test('isolates a shared SIGKILL, quarantines only the poison run and never auto-claims it again', async () => {
  const dataDir = profile();
  const store = new RuntimeStore(join(dataDir, 'runtime.sqlite'));
  const { id: botId } = store.createBot('bot', { name: 'test', provider: 'mock', model: 'test', instructions: '' });
  const { id: threadId } = store.createThread('thread', { botId });
  const poison = store.startRun('x', { threadId, prompt: 'poison' }).id;
  const healthy = store.startRun('y', { threadId, prompt: 'healthy' }).id;
  store.close();
  for (let attempt = 1; attempt <= 3; attempt++) {
    await killAt(new URL('./poison-child.ts', import.meta.url), { dataDir, poison }, 'streaming');
    const snapshot = inspect(dataDir);
    expect(snapshot.runs[0]).toMatchObject({ id: poison, status: 'running', attempt });
    expect(snapshot.leases.map(l => l.runId).sort()).toEqual(attempt === 1 ? [poison, healthy].sort() : [poison]);
  }
  for (let boot = 0; boot < 2; boot++) {
    const runtime = await startRuntime({ dataDir, token: randomBytes(32).toString('hex'), sweepMs: 20 });
    try {
      await expect.poll(() => inspect(dataDir).runs.map(r => r.status), { timeout: 5000 })
        .toEqual(['failed', 'succeeded']);
      expect(runtime.store.claim('probe', poison)).toBeUndefined();
    } finally {
      await runtime.close();
    }
    const after = inspect(dataDir);
    expect(after.leases).toEqual([]);
    expect(after.runs[0]).toMatchObject({ attempt: 3, error: 'poison_pill_quarantined' });
    expect(after.events.filter(e => e.type === 'run.status' && e.runId === poison && e.status === 'running'))
      .toHaveLength(3);
    expect(after.messages.filter(m => m.role === 'assistant')).toMatchObject([{ runId: healthy, content: 'healthy' }]);
    expect(after.events.filter(e => e.type === 'message.created' && e.message.role === 'assistant')).toHaveLength(1);
  }
});
