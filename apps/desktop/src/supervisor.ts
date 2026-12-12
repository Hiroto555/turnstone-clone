import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { Endpoint } from './runtime.js';
import type { CoreState } from './bridge.js';
import { serve, type Broker } from './broker.js';

// Wave 2 packages build independently; use only their built entry points.
export const packages = join(import.meta.dirname, '../../../packages');

export class Supervisor {
  private child?: ChildProcess | undefined;
  private endpoint?: Endpoint | undefined;
  private retry?: NodeJS.Timeout | undefined;
  private failures = 0;
  private stopping = false;

  constructor(private readonly dataDir: string, private readonly broker?: Broker) {}

  status(): CoreState {
    if (this.endpoint) return 'ready';
    return this.failures > 5 ? 'stopped' : 'starting';
  }

  current = (): Endpoint => {
    if (!this.endpoint) throw new Error('Offline');
    return this.endpoint;
  };

  start() {
    if (this.stopping || this.child) return;
    clearTimeout(this.retry);
    const token = randomBytes(32).toString('hex');
    const child = fork(join(import.meta.dirname, 'core.mjs'), [], {
      execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ELECTRON_RUN_AS_NODE: '1', PATH: process.env.PATH, HOME: process.env.HOME,
        SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.USERPROFILE },
    });
    this.child = child;
    const dispose = this.broker && serve(child, this.broker);
    child.once('disconnect', () => dispose?.());
    const startup = setTimeout(() => child.kill('SIGKILL'), 30_000);
    let stable: NodeJS.Timeout | undefined;
    child.on('message', (data: unknown) => {
      if (this.stopping || child !== this.child || this.endpoint || !data || typeof data !== 'object' ||
          !('type' in data) || data.type !== 'ready' || !('port' in data) || typeof data.port !== 'number' ||
          !Number.isInteger(data.port) || data.port < 1 || data.port > 65535) return;
      clearTimeout(startup);
      this.endpoint = { token, port: data.port };
      stable = setTimeout(() => { this.failures = 0; }, 60_000);
    });
    child.once('error', () => { if (child.pid) child.kill(); });
    child.once('close', () => {
      dispose?.();
      clearTimeout(startup);
      clearTimeout(stable);
      this.endpoint = undefined;
      this.child = undefined;
      if (!this.stopping && ++this.failures <= 5) {
        this.retry = setTimeout(() => this.start(), 500 * 2 ** (this.failures - 1));
      }
    });
    child.send({ type: 'start', dataDir: this.dataDir, token });
  }

  retryNow() {
    this.failures = 0;
    this.start();
  }

  async stop() {
    this.stopping = true;
    clearTimeout(this.retry);
    const child = this.child;
    if (!child) return;
    await new Promise<void>(resolve => {
      const force = setTimeout(() => child.kill('SIGKILL'), 5_000);
      child.once('close', () => { clearTimeout(force); resolve(); });
      if (child.connected) child.send({ type: 'stop' });
      else child.kill();
    });
  }
}
