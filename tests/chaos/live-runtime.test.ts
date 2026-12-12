import { fork } from 'node:child_process';
import { once } from 'node:events';
import { eventSubscription } from '@turnstone/core-runtime';
import { killAt } from './harness.js';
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
