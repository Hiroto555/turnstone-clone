import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';

export function profile() {
  // Low-level Brain operations require the same canonical path as the store.
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'turnstone-chaos-')));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function barrier() {
  let release!: () => void;
  const reached = new Promise<void>(resolve => { release = resolve; });
  return { reached, release };
}

export async function boot(worker: URL, start: object) {
  const child = fork(worker, { execArgv: [], timeout: 12_000, killSignal: 'SIGKILL' });
  const closed = once(child, 'close');
  child.send({ type: 'start', ...start });
  const [code, signal] = await closed;
  if (code !== 0) throw new Error('Core restart failed: ' + (signal ?? code));
}

// The worker parks at the boundary. Never infer a commit from elapsed time.
export async function killAt(worker: URL, start: object, point: string, whileParked?: () => Promise<void>) {
  const child = fork(worker, { execArgv: [] });
  const closed = new Promise<string | number | null>(resolve => {
    child.once('close', (code, signal) => resolve(signal ?? code));
  });
  let exit: string | number | null;
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Missed barrier: ' + point)), 10_000);
      child.once('close', code => {
        clearTimeout(timer);
        reject(new Error('Exited before ' + point + ': ' + code));
      });
      child.once('error', reject);
      child.once('message', message => {
        if (message === point) resolve();
        else reject(new Error('Unexpected barrier: ' + String(message)));
      });
      child.send({ type: 'start', ...start, point });
    });
    await whileParked?.();
  } finally {
    child.kill('SIGKILL');
    exit = await closed;
  }
  if (exit !== 'SIGKILL') throw new Error('Expected SIGKILL, got ' + exit);
}
