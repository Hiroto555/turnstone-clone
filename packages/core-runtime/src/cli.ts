import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { ProviderEventSchema, type Provider, type ProviderEvent } from '@turnstone/shared';

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

async function reap(child: ChildProcessWithoutNullStreams, exited: Promise<void>, graceMs: number) {
  child.stdin.end();
  child.stdout.resume();
  const pid = child.pid;
  if (!pid) return;
  await Promise.race([exited, delay(graceMs, undefined, { ref: false })]);
  if (signalGroup(pid, 'SIGTERM')) {
    await delay(graceMs);
    if (signalGroup(pid, 'SIGKILL')) {
      // The launcher may already be reaped while a grandchild still holds its port.
      const deadline = performance.now() + 1000;
      while (signalGroup(pid, 0) && performance.now() < deadline) await delay(10);
    }
  }
  await exited;
  child.stdout.destroy();
  child.stderr.destroy();
}

// Trusted POSIX adapters only. One JSON request on stdin; one ProviderEvent per stdout line.
export function createCliProvider(id: Provider['id'], command: string, args: string[], graceMs = 250):
  Provider & { drain(): Promise<void> } {
  if (process.platform === 'win32') throw new Error('process_groups_required');
  const active = new Set<Promise<void>>();
  return {
    id,
    async *stream(input, signal): AsyncGenerator<ProviderEvent> {
      signal.throwIfAborted();
      const child = spawn(command, args, {
        detached: true, env: { PATH: process.env.PATH, HOME: process.env.HOME }, stdio: 'pipe',
      });
      const exited = new Promise<void>(resolve => {
        child.once('error', () => resolve());
        child.once('exit', () => resolve());
      });
      child.stdin.on('error', () => {});
      child.stderr.resume();
      let closing: Promise<void> | undefined;
      const stop = () => {
        if (!closing) {
          closing = reap(child, exited, graceMs);
          active.add(closing);
          void closing.then(() => active.delete(closing!), () => active.delete(closing!));
        }
        return closing;
      };
      const abort = () => { void stop(); };
      signal.addEventListener('abort', abort, { once: true });
      try {
        child.stdin.end(JSON.stringify(input) + '\n');
        let buffer = '';
        child.stdout.setEncoding('utf8');
        for await (const chunk of child.stdout) {
          signal.throwIfAborted();
          buffer += chunk;
          let end: number;
          while ((end = buffer.indexOf('\n')) !== -1) {
            if (end > 1_048_576) throw new Error('oversized_frame');
            const line = buffer.slice(0, end);
            buffer = buffer.slice(end + 1);
            const event = ProviderEventSchema.parse(JSON.parse(line));
            yield event;
            if (event.type !== 'delta') return;
          }
          if (buffer.length > 1_048_576) throw new Error('oversized_frame');
        }
        yield { type: 'error', code: 'invalid_response' };
      } finally {
        signal.removeEventListener('abort', abort);
        await stop();
      }
    },
    async drain() {
      await Promise.all(active);
    },
  };
}
