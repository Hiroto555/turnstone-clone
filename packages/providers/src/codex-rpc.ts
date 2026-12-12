import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { MAX_RETRY_AFTER_MS } from '@turnstone/shared';
import { lines, MAX_FRAME_BYTES, parseJson } from './http.js';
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

type Json = Record<string, unknown>;

// Turn errors carry codexErrorInfo directly; JSON-RPC errors put it in data.
// Never infer a quota wait from an outer compaction error's message.
export function codexFailure(error: unknown): ProviderError {
  const outer = object(error);
  const data = outer.data == null ? outer : object(outer.data);
  const info = data.codexErrorInfo ?? outer.codexErrorInfo ?? data.code ?? outer.code;
  if (info === 'unauthorized') return new ProviderError('auth_required');
  const tagged = typeof info === 'object' && info !== null ? object(info) : undefined;
  const quota = tagged?.rateLimitExceeded ?? tagged?.usageLimitExceeded;
  if (info === 'rateLimitExceeded' || info === 'usageLimitExceeded' || quota != null) {
    const wait = quota != null ? object(quota).retryAfterMs : data.retryAfterMs ?? outer.retryAfterMs;
    const delay = typeof wait === 'number' && Number.isSafeInteger(wait) && wait >= 0
      ? Math.min(wait, MAX_RETRY_AFTER_MS) : undefined;
    return new ProviderError('rate_limit', delay);
  }
  if (info === 'contextWindowExceeded' || info === 'inputTooLarge' || outer.code === -32602)
    return new ProviderError('invalid_response');
  return new ProviderError('unavailable');
}

export class CodexRpc {
  private readonly closed: Promise<void>;
  private readonly stdout: AsyncGenerator<string>;
  private sequence = 0;
  private closing?: Promise<void>;
  private readonly early: Json[] = [];
  private queuedBytes = 0;

  private constructor(private child: ChildProcessWithoutNullStreams, private signal: AbortSignal,
    private unlock: () => void) {
    this.closed = new Promise(resolve => child.once('close', () => resolve()));
    const fail = () => child.stdout.destroy(new ProviderError('unavailable'));
    child.once('error', fail);
    child.stdin.on('error', fail);
    child.stderr.on('error', fail);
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
    void this.close().catch(() => {}); // The caller and drain await the same result.
  };

  close() {
    return this.closing ??= this.shutdown();
  }

  private async shutdown() {
    this.signal.removeEventListener('abort', this.interrupt);
    this.child.stdin.end();
    this.child.stdout.destroy();
    this.child.stderr.destroy();
    await grace(this.closed, 150);
    if (signalOwner(this.child, 'SIGTERM')) {
      await grace(this.closed, 300);
      signalOwner(this.child, 'SIGKILL');
    }
    // A wrapper may exit before its process group. Never release an unconfirmed profile.
    const deadline = performance.now() + 1_000;
    if (!await grace(this.closed, 1_000)) throw new ProviderError('timeout');
    while (signalOwner(this.child, 0)) {
      if (performance.now() >= deadline) throw new ProviderError('timeout');
      await delay(10);
    }
    this.unlock();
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
    return { message, line: frame.value };
  }

  async call(method: string, params: Json): Promise<Json> {
    const id = ++this.sequence;
    this.send({ id, method, params });
    for (;;) {
      const { message, line } = await this.read();
      if (message.id === id) {
        if (message.error) throw codexFailure(message.error);
        return object(message.result);
      }
      if ('id' in message) invalid();
      if (method === 'turn/start' || method === 'account/login/start') {
        this.queuedBytes += Buffer.byteLength(line);
        if (this.early.length >= 128 || this.queuedBytes > MAX_FRAME_BYTES) invalid();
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
