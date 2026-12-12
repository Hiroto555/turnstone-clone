import { randomBytes } from 'node:crypto';
import { expect, onTestFinished, vi } from 'vitest';
import { http, startRuntime } from '@turnstone/core-runtime';
import { createLogger, OAuthOwner, RefreshError, type SecretStore, type StoredGrant } from '@turnstone/providers';
import { authContracts } from './auth.contract.js';
import type { AuthIO, AuthTarget, Diagnose } from './auth.js';
import { profile } from './harness.js';
import { httpReplay } from './live-runtime.js';
import { inspect } from './probe.js';

// The fixture numbers count issued grants. The real vault also changes its CAS
// version on a fence, before the issuer has returned a new grant.
const vaults = new WeakMap<AuthIO, Map<string, StoredGrant>>();
function tokens(id: string, generation: number) {
  return { accessToken: 'fixture-' + generation, refreshToken: JSON.stringify([id, generation]), expiresAt: 10_000 };
}

function open(io: AuthIO): AuthTarget {
  const vault = vaults.get(io) ?? new Map<string, StoredGrant>();
  vaults.set(io, vault);
  function read(id: string) {
    const grant = io.read(id);
    if (grant.state === 'signed_out') return null;
    if (grant.state === 'expired') {
      vault.set(id, { state: 'ready', generation: String(grant.generation), tokens: tokens(id, grant.generation) });
    }
    return vault.get(id)!;
  }
  const store: SecretStore = {
    protection: async () => 'os',
    read: async id => read(id),
    async compareAndSwap(id, expected, next) {
      if ((read(id)?.generation ?? null) !== expected) return false;
      const { generation } = io.read(id);
      if (next?.state === 'invalid') throw new Error('Unexpected invalid grant');
      io.save(id, { generation: generation + Number(next?.state !== 'refreshing'), state: next?.state ?? 'signed_out' });
      if (next) vault.set(id, next);
      else vault.delete(id);
      return true;
    },
  };
  const owner = new OAuthOwner(store, async token => {
    const [id, generation] = JSON.parse(token) as [string, number];
    await io.rotate(id, generation);
    return { status: 'ok', tokens: tokens(id, generation + 1) };
  }, () => 1);
  return {
    logout: id => owner.signOut(id),
    async refresh(id, _caller, observed) {
      try {
        const access = await owner.access(id, String(observed));
        expect(access.generation).toBe(vault.get(id)?.generation);
        return { provider: 'chatgpt', status: 'ready' };
      } catch (error) {
        if (!(error instanceof RefreshError)) throw error;
        const state = io.read(id).state;
        if (state !== 'refreshing' && state !== 'signed_out') throw error;
        return { provider: 'chatgpt', status: state === 'signed_out' ? 'signed_out' : 'reauth_required' };
      }
    },
  };
}

const diagnose: Diagnose = async (input, emit) => {
  const record = input as Record<string, unknown>;
  createLogger(line => {
    emit('structured log', JSON.parse(line).fields);
    emit('structured log', line);
  })('error', record);

  const dataDir = profile();
  const token = randomBytes(32).toString('hex');
  const details = record.details as {
    headers: { authorization: string; cookie: string };
    nested: { apiKey: string; access_token: string; refresh_token: string }[];
  }[];
  const { headers, nested } = details[0]!;
  const runtime = await startRuntime({
    dataDir, token,
    providers: [{
      id: 'mock',
      async *stream() {
        yield { type: 'delta', text: headers.authorization.slice(0, 3) };
        yield { type: 'delta', text: headers.authorization.slice(3) };
        yield { type: 'error', code: record.code as 'auth_required' };
      },
    }],
  });
  onTestFinished(() => runtime.close());
  const { store } = runtime;
  const bot = store.createBot('bot', { name: 'bot', model: 'model', instructions: '', provider: 'mock' });
  const { id: threadId } = store.createThread('thread', { botId: bot.id });
  const prompt = [record.operationId, nested[0]!.apiKey, 'cookie=' + headers.cookie,
    'access_token=' + nested[0]!.access_token, 'refresh_token=' + nested[0]!.refresh_token].join('\n');
  const run = store.startRun('request', { threadId, prompt });
  await vi.waitFor(() => expect(store.getRun(run.id).status).toBe('failed'));
  const response = await fetch('http://127.0.0.1:' + runtime.port + http.getThread.path + '?threadId=' + threadId,
    { headers: { Authorization: 'Bearer ' + token } });
  expect(response.status).toBe(200);
  emit('UI', await response.text());
  await runtime.close();
  const history = inspect(dataDir);
  expect(history.messages[0]!.content).toContain('[redacted]');
  expect(history.messages[0]!.content.match(/\[redacted\]/g)).toHaveLength(4);
  emit('history', history);
  const chunks = [];
  for await (const chunk of httpReplay(dataDir, threadId, new Headers())) chunks.push(chunk);
  emit('SSE replay', Buffer.concat(chunks).toString());
};

authContracts(open, diagnose);
