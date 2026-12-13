import { codexLoginUrl, type AuthStatus, type GitHubReader, type PullRequest,
  type ProviderRequest, type Provider as Model } from '@turnstone/shared';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import type { SafeStorage } from 'electron';
import { packages } from './supervisor.js';

type Provider = AuthStatus['provider'];
type Key = Exclude<Provider, 'chatgpt'>;

export class Vault {
  constructor(
    private readonly directory: string,
    private readonly storage: SafeStorage,
    private readonly platform = process.platform,
  ) {}

  assertAvailable() {
    if (!this.storage.isEncryptionAvailable() ||
        (this.platform === 'linux' && !['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6']
          .includes(this.storage.getSelectedStorageBackend()))) throw new Error('Unavailable');
  }

  private file(provider: Key) {
    return join(this.directory, provider + '.bin');
  }

  read(provider: Key) {
    this.assertAvailable();
    const file = this.file(provider);
    let encrypted;
    try {
      encrypted = readFileSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    const value = this.storage.decryptString(encrypted);
    if (!value?.trim()) throw new Error('Unavailable');
    return value;
  }

  write(provider: Key, value: string) {
    this.read(provider); // A locked or damaged record must never be silently replaced.
    this.assertAvailable();
    const file = this.file(provider);
    const encrypted = this.storage.encryptString(value);
    if (!encrypted.length) throw new Error('Unavailable');
    this.replace(file, encrypted);
  }

  private replace(file: string, data: Buffer) {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const temp = file + '.' + randomUUID();
    try {
      writeFileSync(temp, data, { mode: 0o600, flag: 'wx', flush: true });
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  private deadlineFile(connection: string) {
    if (!/^[a-f0-9]{64}$/.test(connection)) throw new Error('Unavailable');
    return join(this.directory, 'github-' + connection + '.deadline');
  }

  // Main is the single profile writer. Neither the token nor its identifier crosses IPC.
  readonly githubCooldown = {
    processScope: () => 'vault:' + (existsSync(this.directory)
      ? realpathSync.native(this.directory) : resolve(this.directory)),
    read: (connection: string): number => {
      try {
        const value = readFileSync(this.deadlineFile(connection), 'utf8');
        if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error('Unavailable');
        return Number(value);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
        throw error;
      }
    },
    readElapsed: (connection: string, boot: string): number => {
      // A single sidecar per connection keeps the numeric wall file readable by older versions.
      try {
        const value = readFileSync(this.deadlineFile(connection) + '.clock', 'utf8');
        const match = /^([a-f0-9]{64}):(\d+)$/.exec(value);
        if (!match || !Number.isSafeInteger(Number(match[2]))) throw new Error('Unavailable');
        return match[1] === boot ? Number(match[2]) : 0;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
        throw error;
      }
    },
    extend: (connection: string, until: number, timer?: { boot: string; until: number }) => {
      if (!Number.isSafeInteger(until) || until < 0) throw new Error('Unavailable');
      if (timer && (!/^[a-f0-9]{64}$/.test(timer.boot) ||
          !Number.isSafeInteger(timer.until) || timer.until < 0)) throw new Error('Unavailable');
      if (until > this.githubCooldown.read(connection)) this.replace(this.deadlineFile(connection), Buffer.from(String(until)));
      if (timer && timer.until > this.githubCooldown.readElapsed(connection, timer.boot)) {
        this.replace(this.deadlineFile(connection) + '.clock', Buffer.from(timer.boot + ':' + timer.until));
      }
    },
  };

  remove(provider: Key) {
    rmSync(this.file(provider), { force: true });
  }
}

interface Codex {
  stream?: Model['stream'];
  drain(): Promise<void>;
  status(): Promise<AuthStatus>;
  signIn(signal: AbortSignal): Promise<AuthStatus>;
  signOut(): Promise<AuthStatus>;
}
interface Adapters {
  OpenAIProvider?: new (config: { apiKey(): Promise<string | null> }) => Model;
  CodexProvider: new (config: {
    codexHome: string; openExternal: (url: string) => Promise<void>;
  }) => Codex;
  GitHubPullRequestReader: new (config: { token(): Promise<string | null>; cooldown: Vault['githubCooldown'] }) => GitHubReader;
}
interface Native {
  confirm(provider: Key): Promise<boolean>;
  readText(): Promise<string>;
  clear(): void;
  openExternal(url: string): Promise<void>;
}

export class Auth {
  private codex?: Codex;
  private disposal?: Promise<void>;
  private github?: GitHubReader;
  private readonly pending = new Map<Provider, AbortController>();

  constructor(
    private readonly vault: Vault,
    private readonly home: string,
    private readonly native: Native,
    private readonly load: () => Promise<Adapters> = () =>
      import(pathToFileURL(join(packages, 'providers/dist/index.js')).href),
  ) {}

  private async client() {
    const { CodexProvider } = await this.load();
    if (this.disposal) throw new Error('Unavailable');
    mkdirSync(this.home, { recursive: true, mode: 0o700 });
    return this.codex ??= new CodexProvider({
      codexHome: this.home,
      openExternal: async value => this.native.openExternal(codexLoginUrl(value)),
    });
  }

  async status(provider: Provider): Promise<AuthStatus> {
    try {
      if (provider === 'chatgpt') return await (await this.client()).status();
      return { provider, status: this.vault.read(provider) === null ? 'signed_out' : 'ready' };
    } catch {
      return { provider, status: 'unavailable' };
    }
  }

  async signIn(provider: Provider): Promise<AuthStatus> {
    if (this.disposal) throw new Error('Unavailable');
    if (this.pending.has(provider)) throw new Error('Busy');
    const request = new AbortController();
    this.pending.set(provider, request);
    try {
      if (provider === 'chatgpt') {
        const client = await this.client();
        request.signal.throwIfAborted();
        const result = await client.signIn(request.signal);
        request.signal.throwIfAborted();
        return result;
      }
      this.vault.read(provider);
      if (!await this.native.confirm(provider)) return this.status(provider);
      request.signal.throwIfAborted();
      this.vault.assertAvailable();
      const key = (await this.native.readText()).trim();
      request.signal.throwIfAborted();
      const pattern = provider === 'openai' ? /^sk-[\w-]{12,500}$/ : /^(github_pat_|ghp_)[\w-]{12,500}$/;
      if (!pattern.test(key)) throw new Error('Invalid key');
      this.vault.write(provider, key);
      const clipboard = await this.native.readText().catch(() => '');
      if (clipboard.trim() === key) this.native.clear();
      request.signal.throwIfAborted();
      return { provider, status: 'ready' };
    } finally {
      this.pending.delete(provider);
    }
  }

  async signOut(provider: Provider): Promise<AuthStatus> {
    this.pending.get(provider)?.abort();
    if (provider === 'chatgpt') return (await this.client()).signOut();
    this.vault.remove(provider);
    return { provider, status: 'signed_out' };
  }

  cancelPending() {
    for (const pending of this.pending.values()) pending.abort();
  }

  dispose() {
    return this.disposal ??= this.shutdown();
  }

  private async shutdown() {
    this.cancelPending();
    if (!this.codex) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.codex.drain(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Codex shutdown timed out')), 2_500);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  async *stream(provider: 'openai' | 'chatgpt', input: ProviderRequest, signal: AbortSignal) {
    if (provider === 'chatgpt') {
      const client = await this.client();
      signal.throwIfAborted();
      if (!client.stream) throw new Error('Unavailable');
      yield* client.stream(input, signal);
    } else {
      const { OpenAIProvider } = await this.load();
      signal.throwIfAborted();
      if (!OpenAIProvider) throw new Error('Unavailable');
      const client = new OpenAIProvider({ apiKey: async () => this.vault.read('openai') });
      yield* client.stream(input, signal);
    }
  }

  private async reader() {
    const { GitHubPullRequestReader } = await this.load();
    return this.github ??= new GitHubPullRequestReader({
      token: async () => this.vault.read('github'), cooldown: this.vault.githubCooldown,
    });
  }

  async getPullRequest(repository: string, number: number, signal: AbortSignal) {
    const pr = await (await this.reader()).get(repository, number, signal);
    if (pr.repository !== repository || pr.number !== number) throw new Error('Invalid pull request');
    return { ...pr, body: '' };
  }

  async *listOpen(repository: string, signal: AbortSignal) {
    const reader = await this.reader();
    for await (const pr of reader.listOpen(repository, signal)) {
      if (pr.repository !== repository) throw new Error('Invalid list');
      yield { ...pr, body: '' };
    }
  }

  async listPullRequests(repository: string) {
    const pulls: PullRequest[] = [];
    for await (const pr of this.listOpen(repository, AbortSignal.timeout(30_000))) {
      pulls.push(pr);
      if (pulls.length === 1000) break;
    }
    return pulls;
  }
}
