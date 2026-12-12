import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { lines, parseJson } from './http.js';
import { abortable, invalid, object, ProviderError } from './stream.js';

export interface CodexOptions {
  /** Dedicated, private directory, created by Main. Never point at the user's CLI profile. */
  codexHome: string;
  openExternal: (url: string) => Promise<void>;
  executable?: string;
  timeoutMs?: number;
  loginTimeoutMs?: number;
}

const busy = new Map<string, Promise<void>>();

// Serialize app-server lifetimes per profile, including auth changes. Only Codex
// touches the login or refresh token, and a cancelled waiter must not unlock it.
async function lock(home: string, signal: AbortSignal) {
  while (busy.has(home)) await abortable(busy.get(home)!, signal);
  signal.throwIfAborted();
  let release!: () => void;
  busy.set(home, new Promise<void>(resolve => { release = resolve; }));
  return () => {
    busy.delete(home);
    release();
  };
}

function launch(home: string, executable: string) {
  const env: NodeJS.ProcessEnv = { CODEX_HOME: home };
  for (const key of ['PATH', 'HOME', 'LANG', 'TMPDIR', 'USER', 'SystemRoot', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const config = [
    'cli_auth_credentials_store="keyring"', 'forced_login_method="chatgpt"',
    'sandbox_mode="read-only"', 'approval_policy="never"', 'web_search="disabled"',
    'features.shell_tool=false', 'features.unified_exec=false', 'features.apps=false',
    'features.multi_agent=false', 'features.plugins=false', 'features.hooks=false',
    'features.memories=false', 'features.image_generation=false', 'mcp_servers={}',
  ];
  return spawn(executable, ['app-server', ...config.flatMap(option => ['-c', option])], {
    cwd: home, env, detached: process.platform !== 'win32', windowsHide: true,
  });
}

function terminate(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals) {
  if (!child.pid) return false;
  try {
    if (process.platform !== 'win32') return process.kill(-child.pid, signal);
    return child.exitCode === null && !child.signalCode && child.kill(signal);
  } catch { return false; }
}

function grace(closed: Promise<void>, ms: number) {
  return new Promise<void>(resolve => {
    const timer = setTimeout(resolve, ms);
    void closed.then(() => { clearTimeout(timer); resolve(); });
  });
}

type Json = Record<string, unknown>;

export class CodexRpc {
  private readonly closed: Promise<void>;
  private readonly stdout: AsyncGenerator<string>;
  private sequence = 0;
  private closing?: Promise<void>;
  private readonly early: Json[] = [];
  private queuedChars = 0;

  private constructor(private child: ChildProcessWithoutNullStreams, private signal: AbortSignal,
    private unlock: () => void) {
    this.closed = new Promise(resolve => child.once('close', () => resolve()));
    child.once('error', () => child.stdout.destroy(new ProviderError('unavailable')));
    child.stdin.on('error', () => child.stdout.destroy(new ProviderError('unavailable')));
    child.stderr.resume();
    this.stdout = lines(child.stdout);
    signal.addEventListener('abort', this.interrupt, { once: true });
  }

  static async connect(options: CodexOptions, signal: AbortSignal, owners: Set<CodexRpc>) {
    if (!isAbsolute(options.codexHome)) throw new ProviderError('unavailable');
    const home = await realpath(options.codexHome);
    const unlock = await lock(home, signal);
    let rpc;
    try {
      signal.throwIfAborted();
      const owner = new CodexRpc(launch(home, options.executable ?? 'codex'), signal, () => {
        owners.delete(owner);
        unlock();
      });
      owners.add(owner);
      rpc = owner;
      await rpc.call('initialize', { clientInfo: { name: 'turnstone', title: 'Turnstone', version: '1.0.0' } });
      rpc.send({ method: 'initialized', params: {} });
      return rpc;
    } catch (error) {
      if (rpc) await rpc.close();
      else unlock();
      throw error;
    }
  }

  private interrupt = () => {
    void this.close();
  };

  close() {
    return this.closing ??= this.shutdown();
  }

  private async shutdown() {
    this.signal.removeEventListener('abort', this.interrupt);
    try {
      this.child.stdin.end();
      this.child.stdout.destroy();
      this.child.stderr.destroy();
      await grace(this.closed, 150);
      if (terminate(this.child, 'SIGTERM')) {
        await grace(this.closed, 300);
        terminate(this.child, 'SIGKILL');
      }
      await this.closed;
    } finally {
      this.unlock();
    }
  }

  private send(frame: Json) {
    this.signal.throwIfAborted();
    this.child.stdin.write(JSON.stringify(frame) + '\n');
  }

  private async read() {
    this.signal.throwIfAborted();
    const frame = await this.stdout.next();
    this.signal.throwIfAborted();
    if (frame.done) invalid();
    const message = object(parseJson(frame.value));
    if ('id' in message && 'method' in message) {
      // No approval, filesystem, shell, or tool callbacks on this channel.
      throw new ProviderError('unavailable');
    }
    return { message, length: frame.value.length };
  }

  async call(method: string, params: Json): Promise<Json> {
    const id = ++this.sequence;
    this.send({ id, method, params });
    for (;;) {
      const { message, length } = await this.read();
      if (message.id === id) {
        if (message.error) throw new ProviderError('unavailable');
        return object(message.result);
      }
      if ('id' in message) invalid();
      if (method === 'turn/start' || method === 'account/login/start') {
        this.queuedChars += length;
        if (this.early.length >= 128 || this.queuedChars > 4_000_000) invalid();
        this.early.push(message);
      }
    }
  }

  async notification() {
    const message = this.early.shift() ?? (await this.read()).message;
    if (typeof message.method !== 'string' || 'id' in message) invalid();
    return { method: message.method, params: object(message.params) };
  }
}
