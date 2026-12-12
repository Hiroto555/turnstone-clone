import { isAbsolute } from 'node:path';
import { startRuntime } from './server.js';

let runtime: ReturnType<typeof startRuntime> | undefined;
let stopping = false;

async function stop() {
  if (stopping) return;
  stopping = true;
  try {
    await (await runtime)?.close();
  } catch {
    process.exitCode = 1;
  } finally {
    if (process.connected) process.disconnect();
  }
}

if (!process.send) throw new Error('ipc_required');
process.once('disconnect', stop);
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
process.on('message', async (message: unknown) => {
  if (!message || typeof message !== 'object' || !('type' in message)) return;
  if (message.type === 'stop') return stop();
  if (message.type !== 'start' || runtime || stopping) return;
  try {
    if (!('dataDir' in message) || typeof message.dataDir !== 'string' || !isAbsolute(message.dataDir) ||
      !('token' in message) || typeof message.token !== 'string') throw new Error('invalid_init');
    runtime = startRuntime({ dataDir: message.dataDir, token: message.token });
    const { port } = await runtime;
    if (!stopping) process.send?.({ type: 'ready', port });
  } catch {
    process.exitCode = 1;
    if (process.connected) process.send?.({ type: 'error', code: 'startup_failed' });
    await stop();
  }
});
