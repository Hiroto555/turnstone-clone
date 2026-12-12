import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { ProviderError } from './stream.js';

function signalOwner(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals | 0) {
  if (!child.pid) return false;
  try {
    if (process.platform !== 'win32') return process.kill(-child.pid, signal);
    return child.exitCode === null && !child.signalCode && child.kill(signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw new ProviderError('unavailable');
  }
}

function grace(closed: Promise<void>, ms: number) {
  return new Promise<boolean>(resolve => {
    const timer = setTimeout(() => resolve(false), ms);
    void closed.then(() => { clearTimeout(timer); resolve(true); });
  });
}

export async function reap(child: ChildProcessWithoutNullStreams, closed: Promise<void>) {
  await grace(closed, 150);
  if (signalOwner(child, 'SIGTERM')) {
    await grace(closed, 300);
    signalOwner(child, 'SIGKILL');
  }
  // A wrapper may exit before its process group. Never release an unconfirmed profile.
  const deadline = performance.now() + 1_000;
  if (!await grace(closed, 1_000)) throw new ProviderError('timeout');
  while (signalOwner(child, 0)) {
    if (performance.now() >= deadline) throw new ProviderError('timeout');
    await delay(10);
  }
}
