import { fork } from 'node:child_process';
import { once } from 'node:events';
import { publish } from './atomic.js';
import { authContracts } from './auth.contract.js';
import { referenceAuth, referenceDiagnostics } from './auth.js';
import { brainContracts, publicationContracts } from './brain.contract.js';
import { referenceBrain } from './brain.js';
import { killAt } from './harness.js';
import { routineContracts } from './routine.contract.js';
import { referenceConversation, referenceSchedule } from './routine.js';
import { Runtime } from './runtime.js';
import { recoveryContracts, workerContracts } from './runtime.contract.js';
import { sseContracts } from './sse.contract.js';
import { replay, subscriber } from './sse.js';

authContracts(referenceAuth, referenceDiagnostics);
routineContracts(referenceSchedule, referenceConversation);
brainContracts(referenceBrain);
publicationContracts(publish);
workerContracts(dir => new Runtime(dir));
sseContracts(dir => new Runtime(dir), replay, subscriber);
const worker = new URL('./runtime.ts', import.meta.url);
recoveryContracts({
  crash: (dataDir, point, now) => killAt(worker, { dataDir, now }, point),
  async boot(dataDir, now) {
    const child = fork(worker, { execArgv: [], timeout: 10_000, killSignal: 'SIGKILL' });
    const closed = once(child, 'close');
    child.send({ type: 'start', dataDir, now });
    const [code, signal] = await closed;
    if (code !== 0) throw new Error('Startup failed: ' + (signal ?? code));
  },
}, replay, subscriber);
