import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { MAX_RETRY_AFTER_MS } from '@turnstone/shared';
import { abortable } from './stream.js';

export interface OAuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

export type StoredGrant = { generation: string } & (
  | { state: 'ready'; tokens: OAuthTokens; retryAt?: number }
  | { state: 'refreshing'; tokens: OAuthTokens }
  | { state: 'invalid' }
);

/** Main-only. CAS must check the generation and durably replace the entire encrypted
 * record atomically. A locked/corrupt store must throw, never return "absent". */
export interface SecretStore {
  protection(): Promise<'os' | 'basic_text' | 'unknown' | 'unavailable'>;
  read(id: string): Promise<StoredGrant | null>;
  compareAndSwap(id: string, expected: string | null, next: StoredGrant | null): Promise<boolean>;
}

export type RefreshResult =
  | { status: 'ok'; tokens: OAuthTokens }
  | { status: 'invalid_grant' }
  | { status: 'not_processed'; retryAfterMs: number }
  | { status: 'unknown' };

export type Exchange = (refreshToken: string, signal: AbortSignal) => Promise<RefreshResult>;

export class RefreshError extends Error {
  constructor(readonly code: 'unavailable' | 'reauth_required' | 'uncertain' | 'retry_later',
    readonly retryAfterMs?: number) {
    super(code);
  }
}

function valid(tokens: OAuthTokens, now: number) {
  return typeof tokens.accessToken === 'string' && !!tokens.accessToken &&
    typeof tokens.refreshToken === 'string' && !!tokens.refreshToken &&
    Number.isSafeInteger(tokens.expiresAt) && tokens.expiresAt > now;
}

class Access {
  constructor(readonly generation: string, readonly accessToken: string) {}

  toJSON() {
    return { generation: this.generation };
  }

  [inspect.custom]() {
    return this.toJSON();
  }
}

// One instance at the credential owner, shared by all bots. Codex owns its own grants.
export class OAuthOwner {
  readonly #store: SecretStore;
  private readonly pending = new Map<string, Promise<Access>>();
  private readonly writes = new Map<string, Promise<void>>();

  constructor(store: SecretStore, private readonly exchange: Exchange,
    private readonly now = Date.now, private readonly timeoutMs = 30_000) {
    this.#store = store;
  }

  private async secure<T>(operation: () => Promise<T>): Promise<T> {
    try {
      if (await this.#store.protection() === 'os') return await operation();
    } catch {
      // Never surface keychain errors or fall back to plaintext.
    }
    throw new RefreshError('unavailable');
  }

  private read(id: string) {
    return this.secure(() => this.#store.read(id));
  }

  private async replace(id: string, generation: string | null, next: StoredGrant | null) {
    if (!await this.secure(() => this.#store.compareAndSwap(id, generation, next))) {
      throw new RefreshError('unavailable');
    }
  }

  private update(id: string, fn: () => Promise<void>): Promise<void> {
    const previous = this.writes.get(id) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(fn).finally(() => {
      if (this.writes.get(id) === task) this.writes.delete(id);
    });
    this.writes.set(id, task);
    return task;
  }

  async signIn(id: string, tokens: OAuthTokens): Promise<void> {
    if (!valid(tokens, this.now())) throw new RefreshError('reauth_required');
    await this.update(id, async () => {
      const previous = await this.read(id);
      await this.replace(id, previous?.generation ?? null, { generation: randomUUID(), state: 'ready', tokens });
      this.pending.delete(id);
    });
  }

  async signOut(id: string): Promise<void> {
    await this.update(id, async () => {
      const previous = await this.read(id);
      if (previous) await this.replace(id, previous.generation, null);
      this.pending.delete(id);
    });
  }

  /** Pass the rejected generation on 401 so a late response cannot rotate its successor. */
  access(id: string, rejectedGeneration?: string): Promise<Access> {
    const active = this.pending.get(id);
    if (active) {
      if (!rejectedGeneration) return active;
      return active.then(result => result.generation === rejectedGeneration
        ? this.access(id, rejectedGeneration) : result);
    }
    const task = this.acquire(id, rejectedGeneration).finally(() => {
      if (this.pending.get(id) === task) this.pending.delete(id);
    });
    this.pending.set(id, task);
    return task;
  }

  private async acquire(id: string, rejected?: string): Promise<Access> {
    const current = await this.read(id);
    if (!current || current.state === 'invalid') throw new RefreshError('reauth_required');
    if (current.state !== 'ready') throw new RefreshError('uncertain');
    const now = this.now();
    if (current.retryAt && current.retryAt > now) throw new RefreshError('retry_later', current.retryAt - now);
    if (!current.retryAt && current.generation !== rejected && valid(current.tokens, now)) {
      return new Access(current.generation, current.tokens.accessToken);
    }

    // Persist the fence BEFORE dispatch. A crash, timeout or failed save leaves
    // the grant in quarantine even across process restarts.
    const fence = randomUUID();
    await this.update(id, () => this.replace(id, current.generation,
      { generation: fence, state: 'refreshing', tokens: current.tokens }));
    const signal = AbortSignal.timeout(this.timeoutMs);
    let result;
    try {
      result = await abortable(this.exchange(current.tokens.refreshToken, signal), signal);
    } catch {
      throw new RefreshError('uncertain');
    }
    const generation = randomUUID();
    if (result.status === 'invalid_grant') {
      await this.update(id, () => this.replace(id, fence, { generation, state: 'invalid' }));
      throw new RefreshError('reauth_required');
    }
    if (result.status === 'not_processed') {
      if (!Number.isSafeInteger(result.retryAfterMs) || result.retryAfterMs < 0) throw new RefreshError('uncertain');
      const retryAfterMs = Math.min(MAX_RETRY_AFTER_MS, result.retryAfterMs);
      const retryAt = this.now() + retryAfterMs;
      if (!Number.isSafeInteger(retryAt)) throw new RefreshError('uncertain');
      await this.update(id, () => this.replace(id, fence, { generation, state: 'ready', tokens: current.tokens, retryAt }));
      throw new RefreshError('retry_later', retryAfterMs);
    }
    if (result.status !== 'ok' || !valid(result.tokens, this.now())) throw new RefreshError('uncertain');
    await this.update(id, () => this.replace(id, fence, { generation, state: 'ready', tokens: result.tokens }));
    return new Access(generation, result.tokens.accessToken);
  }
}
