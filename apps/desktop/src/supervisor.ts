import { fork, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { Endpoint } from './runtime.js';
import type { CoreState } from './bridge.js';
import { serve, type Broker } from './broker.js';

// Wave 2 packages build independently; use only their built entry points.
export const packages = join(import.meta.dirname, '../../../packages');

const crashWindowMs = 10 * 60_000;
const restartLimit = 5;

export class Supervisor {
  private child?: ChildProcess | undefined;
  private endpoint?: Endpoint | undefined;
  private retry?: NodeJS.Timeout | undefined;
  private crashes: number[] = [];
  private stopping = false;
  private retire?: (() => void) | undefined;

  constructor(private readonly dataDir: string, private readonly broker?: Broker) {}

  status(): CoreState {
    if (this.endpoint) return 'ready';
    return this.stopping || this.crashes.length > restartLimit ? 'stopped' : 'starting';
  }

  current = (): Endpoint => {
    if (!this.endpoint) throw new Error('Offline');
    return this.endpoint;
  };

  start() {
    if (this.status() === 'stopped' || this.child) return;
    clearTimeout(this.retry);
    this.retry = undefined;
    const token = randomBytes(32).toString('hex');
    const child = fork(join(import.meta.dirname, 'core.mjs'), [], {
      execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ELECTRON_RUN_AS_NODE: '1', PATH: process.env.PATH, HOME: process.env.HOME,
        SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.USERPROFILE },
    });
    this.child = child;
    const dispose = this.broker && serve(child, this.broker, [token]);
    let retired = false;
    const retire = () => {
      if (retired || child !== this.child) return;
      retired = true;
      clearTimeout(startup);
      this.endpoint = undefined;
      dispose?.();
    };
    this.retire = retire;
    const fail = () => {
      if (retired || child !== this.child) return;
      retire();
      if (child.pid && child.exitCode === null && !child.signalCode) child.kill('SIGKILL');
    };
    const startup = setTimeout(fail, 30_000);
    child.on('error', fail);
    child.once('disconnect', fail);
    child.on('message', (data: unknown) => {
      if (retired || child !== this.child || this.endpoint || !data || typeof data !== 'object' ||
          !('type' in data) || data.type !== 'ready' || !('port' in data) || typeof data.port !== 'number' ||
          !Number.isInteger(data.port) || data.port < 1 || data.port > 65535) return;
      clearTimeout(startup);
      this.endpoint = { token, port: data.port };
    });
    // Only close releases ownership. Earlier error/disconnect events fence ready and IPC.
    child.once('close', () => {
      if (child !== this.child) return;
      retire();
      this.retire = undefined;
      this.child = undefined;
      if (this.stopping) return;
      const now = performance.now();
      this.crashes = this.crashes.filter(time => now - time < crashWindowMs);
      this.crashes.push(now);
      if (this.crashes.length > restartLimit) return;
      const retry = setTimeout(() => {
        if (this.retry === retry) this.start();
      }, 500 * 2 ** (this.crashes.length - 1));
      this.retry = retry;
    });
    child.send({ type: 'start', dataDir: this.dataDir, token });
  }

  retryNow() {
    if (this.child || this.stopping) return;
    if (this.crashes.length > restartLimit) this.crashes = [];
    this.start();
  }

  async stop() {
    this.stopping = true;
    this.retire?.();
    clearTimeout(this.retry);
    this.retry = undefined;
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
