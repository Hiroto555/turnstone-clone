import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { ProviderError } from './stream.js';

function signalOwner(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals | 0) {
  if (!child.pid) return 'gone';
  try {
    if (process.platform !== 'win32') {
      process.kill(-child.pid, signal);
      return 'present';
    }
    return child.exitCode === null && !child.signalCode && child.kill(signal) ? 'present' : 'gone';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return 'gone';
    // Darwin can briefly report EPERM while the last group member exits.
    // It neither proves the group is gone nor permits another signal.
    if (code === 'EPERM') return 'unknown';
    throw new ProviderError('unavailable');
  }
}

function grace(closed: Promise<void>, ms: number) {
  return new Promise<boolean>(resolve => {
    const timer = setTimeout(() => resolve(false), ms);
    void closed.then(() => { clearTimeout(timer); resolve(true); });
  });
}

async function groupExited(child: ChildProcessWithoutNullStreams, closed: Promise<void>, ms: number) {
  const deadline = performance.now() + ms;
  if (!await grace(closed, ms)) return false;
  while (signalOwner(child, 0) !== 'gone') {
    if (performance.now() >= deadline) return false;
    await delay(10);
  }
  return true;
}

export async function reap(child: ChildProcessWithoutNullStreams, closed: Promise<void>) {
  await grace(closed, 150);
  if (signalOwner(child, 'SIGTERM') === 'present') {
    // A wrapper may already be closed. Give its descendants the same grace period.
    if (await groupExited(child, closed, 300)) return;
    if (signalOwner(child, 0) === 'present') signalOwner(child, 'SIGKILL');
  }
  if (!await groupExited(child, closed, 1_000)) throw new ProviderError('timeout');
}
