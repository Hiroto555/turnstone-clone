import { once } from 'node:events';
import { createServer } from 'node:http';
import { inspect } from 'node:util';
import { expect, it, vi } from 'vitest';
import { createLogger, OAuthOwner, type Exchange, type SecretStore, type StoredGrant } from '../src/index.js';

const original = { accessToken: 'old-a', refreshToken: 'old-r', expiresAt: 100 };
const rotated = { accessToken: 'new-a', refreshToken: 'new-r', expiresAt: 10_000 };
const success = { status: 'ok', tokens: rotated } as const;

class Vault implements SecretStore {
  grants = new Map<string, StoredGrant>();
  failSave = false;
  protection: SecretStore['protection'] = async () => 'os';
  async read(id: string) { return this.grants.get(id) ?? null; }
  compareAndSwap = vi.fn(async (id: string, generation: string | null, next: StoredGrant | null) => {
    if ((this.grants.get(id)?.generation ?? null) !== generation) return false;
    if (this.failSave && next?.state === 'ready') throw Error('keychain private');
    if (next) this.grants.set(id, next);
    else this.grants.delete(id);
    return true;
  });
}

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

it('coalesces concurrent 401s, independently refreshes a second account and fences late 401s', async () => {
  const { promise, release } = deferred();
  const store = new Vault();
  const exchange = vi.fn(async (token: string) => {
    if (token === 'old-r') await promise;
    return success;
  });
  const owner = new OAuthOwner(store, exchange, () => 0);
  await owner.signIn('a', original);
  await owner.signIn('b', { ...original, refreshToken: 'other' });
  const a = await owner.access('a');
  const b = await owner.access('b');
  const group = Array.from({ length: 20 }, () => owner.access('a', a.generation));
  expect((await owner.access('b', b.generation)).accessToken).toBe('new-a');
  expect(store.grants.get('a')?.state).toBe('refreshing');
  release();
  const results = await Promise.all(group);
  const saved = store.grants.get('a');
  expect(saved).toMatchObject({ state: 'ready', tokens: rotated });
  expect(results).toEqual(Array(20).fill({ generation: saved?.generation, accessToken: 'new-a' }));
  expect(await owner.access('a', a.generation)).toEqual(results[0]);
  expect(exchange.mock.calls).toEqual([
    ['old-r', expect.any(AbortSignal)], ['other', expect.any(AbortSignal)],
  ]);
});

it('does not revive credentials after logout or overwrite a later login', async () => {
  const store = new Vault();
  const started = deferred();
  const gate = deferred();
  const owner = new OAuthOwner(store, async () => {
    started.release();
    await gate.promise;
    return success;
  }, () => 1);
  await owner.signIn('a', original);
  const attempt = owner.access('a', store.grants.get('a')!.generation);
  await started.promise;
  await owner.signOut('a');
  expect(await store.read('a')).toBeNull();
  await owner.signIn('a', { ...original, accessToken: 'other' });
  gate.release();
  await expect(attempt).rejects.toMatchObject({ code: 'unavailable' });
  expect((await owner.access('a')).accessToken).toBe('other');
});

it.each(['lost_response', 'failed_save', 'timeout', '503'])('does not replay after %s, even on restart', async failure => {
  const store = new Vault();
  const exchange = vi.fn<Exchange>(async () => {
    if (failure === 'lost_response') throw Error('private connection error');
    if (failure === 'timeout') return new Promise(() => {});
    if (failure === '503') return { status: 'unknown' };
    return success;
  });
  const owner = new OAuthOwner(store, exchange, () => 1, 20);
  await owner.signIn('a', original);
  store.failSave = failure === 'failed_save';
  const generation = store.grants.get('a')!.generation;
  await expect(owner.access('a', generation)).rejects.toMatchObject({
    code: store.failSave ? 'unavailable' : 'uncertain',
  });
  expect(store.grants.get('a')).toMatchObject({ state: 'refreshing', tokens: original });
  const restarted = new OAuthOwner(store, exchange, () => 500);
  await expect(restarted.access('a')).rejects.toMatchObject({ code: 'uncertain' });
  expect(exchange).toHaveBeenCalledTimes(1);
  store.failSave = false;
  await restarted.signIn('a', rotated);
  expect((await restarted.access('a')).accessToken).toBe('new-a');
});

it('bounds backoff for an explicitly unprocessed retry without overflowing the timestamp', async () => {
  const store = new Vault();
  let now = 1;
  const owner = new OAuthOwner(store, async () => ({
    status: 'not_processed', retryAfterMs: Number.MAX_SAFE_INTEGER,
  }), () => now);
  await owner.signIn('a', original);
  now = 100;
  await expect(owner.access('a')).rejects.toMatchObject({ code: 'retry_later', retryAfterMs: 86_400_000 });
  expect(store.grants.get('a')).toMatchObject({ state: 'ready', retryAt: 86_400_100 });
});

it('retries only an explicitly unprocessed grant after the backoff; invalid_grant requires login', async () => {
  let now = 1;
  const store = new Vault();
  const exchange = vi.fn<Exchange>()
    .mockResolvedValueOnce({ status: 'not_processed', retryAfterMs: 500 })
    .mockResolvedValueOnce({ status: 'invalid_grant' });
  const owner = new OAuthOwner(store, exchange, () => now);
  await owner.signIn('a', original);
  now = 100;
  await expect(owner.access('a')).rejects.toMatchObject({ code: 'retry_later', retryAfterMs: 500 });
  now = 599;
  await expect(owner.access('a')).rejects.toMatchObject({ code: 'retry_later', retryAfterMs: 1 });
  expect(exchange).toHaveBeenCalledTimes(1);
  now++;
  await expect(owner.access('a')).rejects.toMatchObject({ code: 'reauth_required' });
  expect(store.grants.get('a')).toMatchObject({ state: 'invalid' });
  expect(store.grants.get('a')).not.toHaveProperty('tokens');
  await expect(owner.access('a')).rejects.toMatchObject({ code: 'reauth_required' });
  expect(exchange).toHaveBeenCalledTimes(2);
});

it('fences a second owner sharing the store', async () => {
  const store = new Vault();
  const exchange = vi.fn<Exchange>(async () => success);
  const a = new OAuthOwner(store, exchange, () => 1);
  await a.signIn('a', original);
  const owners = [a, new OAuthOwner(store, exchange, () => 1)];
  const generation = store.grants.get('a')!.generation;
  const results = await Promise.allSettled(owners.map(owner => owner.access('a', generation)));
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  expect(exchange).toHaveBeenCalledTimes(1);
});

it('does not replay a consumed rotation after a mock IdP drops its HTTP response', async () => {
  const consumed: string[] = [];
  const server = createServer(async (request, response) => {
    let token = '';
    for await (const chunk of request) token += chunk;
    consumed.push(token);
    response.destroy();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('missing local address');
    const exchange: Exchange = async (token, signal) => {
      await fetch('http://127.0.0.1:' + address.port, { method: 'POST', body: token, signal, redirect: 'error' });
      return success;
    };
    const store = new Vault();
    const owner = new OAuthOwner(store, exchange, () => 1);
    await owner.signIn('a', original);
    const generation = store.grants.get('a')!.generation;
    await Promise.all(Array.from({ length: 20 }, () =>
      expect(owner.access('a', generation)).rejects.toMatchObject({ code: 'uncertain' })));
    await expect(new OAuthOwner(store, exchange).access('a')).rejects.toMatchObject({ code: 'uncertain' });
    expect(consumed).toEqual(['old-r']);
  } finally {
    server.close();
    await once(server, 'close');
  }
});

it.each(['basic_text', 'unknown', 'unavailable'] as const)('fails closed on %s', async backend => {
  const store = new Vault();
  store.protection = async () => backend;
  const owner = new OAuthOwner(store, async () => success, () => 1);
  await expect(owner.signIn('a', original)).rejects.toMatchObject({ code: 'unavailable' });
  expect(store.compareAndSwap).not.toHaveBeenCalled();
});

it('exposes only the generation when serializing cached or refreshed access', async () => {
  const store = new Vault();
  const owner = new OAuthOwner(store, async () => success, () => 0);
  await owner.signIn('a', original);
  const cached = await owner.access('a');
  const refreshed = await owner.access('a', cached.generation);
  expect(inspect(owner, { depth: null })).not.toContain(rotated.refreshToken);
  expect(cached.accessToken).toBe(original.accessToken);
  expect(refreshed.accessToken).toBe(rotated.accessToken);
  for (const access of [cached, refreshed]) {
    expect(JSON.parse(JSON.stringify(access))).toEqual({ generation: access.generation });
    expect(inspect(access)).not.toContain(access.accessToken);
  }
});

it('redacts before serialization, including cyclic structures, MCP headers, keys and raw errors', () => {
  const lines: string[] = [];
  const log = createLogger(line => lines.push(line), () => ['private-token']);
  const shared = { operation: 'read', code: 'private-token', prompt: 'private prompt', headers: { arbitrary: 'private' } };
  const record: Record<string, unknown> = {
    operation: 'github.list', durationMs: 3, runId: 'sk-proj-private', status: 'Bearer private',
    correlationId: 'https://user:private@test/path?foo=private#private',
    access_token: 'private', refreshToken: 'private', serverKey: '{bad private', env: { ANY: 'private' },
    message: 'private', toJSON: () => 'private',
  };
  record.details = [shared, new Error('private'), record, shared];
  for (const level of ['debug', 'info', 'warn', 'error'] as const) log(level, record);
  expect(lines).toHaveLength(4);
  for (const line of lines) {
    expect(line).not.toContain('private');
    expect(JSON.parse(line).fields).toMatchObject({
      operation: 'github.list', durationMs: 3, runId: '[REDACTED]', status: '[REDACTED]',
      details: [{ operation: 'read' }, '[REDACTED]', '[REDACTED]', { operation: 'read' }],
    });
  }
});
