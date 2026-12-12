import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  IdSchema, ProviderRequestSchema, ProviderEventSchema, PullRequestSchema, RepositorySchema,
  type GitHubReader, type ProviderEvent, type ProviderRequest,
} from '@turnstone/shared';
import { deltaFilter, publicData } from './privacy.js';

type Model = 'openai' | 'chatgpt';
const requestTimeoutMs = 130_000;
const permitLifetimeMs = 30_000;
interface Approval {
  approvalId: string;
  provider: Model;
  runId: string;
  attempt: number;
  operation: string;
  hash: string;
}
interface Generation {
  binding: Readonly<Approval>;
  superseded: AbortController;
  expires?: number;
  forgetAfter: number;
}
export interface Broker extends GitHubReader {
  approve(request: Approval, signal: AbortSignal): Promise<boolean>;
  stream(provider: Model, input: ProviderRequest, signal: AbortSignal): AsyncIterable<ProviderEvent>;
}

// Private fork channel only. Codex login, refresh, logout and turns share the same client in Main.
export function serve(child: ChildProcess, broker: Broker, secrets: readonly string[] = []) {
  const active = new Map<string, AbortController>();
  const generations = new Map<string, Generation>();

  async function dispatch(data: Record<string, unknown>, signal: AbortSignal, emit: (value: unknown) => Promise<void>) {
    if (data.type === 'pulls') {
      const repository = RepositorySchema.max(256).parse(data.repository);
      if ('number' in data) {
        const number = PullRequestSchema.shape.number.parse(data.number);
        const pr = await broker.get(repository, number, signal);
        signal.throwIfAborted();
        if (pr.repository !== repository || pr.number !== number) throw new Error();
        await emit(publicData(PullRequestSchema.parse({ ...pr, body: '' }), secrets));
        return;
      }
      for await (const pr of broker.listOpen(repository, signal)) {
        signal.throwIfAborted();
        if (pr.repository !== repository) throw new Error();
        await emit(publicData(PullRequestSchema.parse({ ...pr, body: '' }), secrets));
      }
      return;
    }
    const { provider } = data;
    if (provider !== 'chatgpt' && provider !== 'openai') throw new Error();
    const runId = IdSchema.parse(data.runId);
    const approvalId = IdSchema.parse(data.approvalId);
    const { hash, attempt, operation } = data;
    if (typeof attempt !== 'number' || !Number.isSafeInteger(attempt) || attempt < 1 ||
        typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash) || operation !== 'provider:' + provider) throw new Error();
    const current = generations.get(runId);
    if (data.type === 'approve') {
      if (current && current.binding.attempt >= attempt) throw new Error();
      const now = performance.now();
      for (const [id, generation] of generations) if (generation.forgetAfter <= now) generations.delete(id);
      const binding = Object.freeze({ approvalId, provider, runId, attempt, operation, hash });
      const generation: Generation = {
        binding, superseded: new AbortController(), forgetAfter: now + requestTimeoutMs + permitLifetimeMs,
      };
      generations.set(runId, generation);
      current?.superseded.abort();
      const decision = AbortSignal.any([signal, generation.superseded.signal]);
      decision.throwIfAborted();
      const ok = await broker.approve(binding, decision);
      decision.throwIfAborted();
      if (generations.get(runId) !== generation) throw new Error();
      if (ok !== true) return emit(false);
      generation.expires = performance.now() + permitLifetimeMs;
      await emit({ ...binding, expires: generation.expires });
      return;
    }
    if (data.type !== 'model' || !current || current.expires === undefined ||
        current.binding.approvalId !== approvalId || current.binding.attempt !== attempt ||
        current.binding.operation !== operation || current.binding.hash !== hash ||
        current.expires !== data.expires) throw new Error();
    const input = ProviderRequestSchema.parse(data.input);
    const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    // Burn only the matching generation, including on attempted input substitution.
    const now = performance.now();
    if (current.expires <= now) throw new Error();
    delete current.expires;
    if (input.runId !== runId || hash !== digest) throw new Error();
    current.forgetAfter = now + requestTimeoutMs;
    const execution = AbortSignal.any([signal, current.superseded.signal]);
    const filter = deltaFilter(secrets);
    execution.throwIfAborted();
    for await (const event of broker.stream(provider, input, execution)) {
      execution.throwIfAborted();
      const parsed = ProviderEventSchema.parse(event);
      await emit(parsed.type === 'delta' ? { ...parsed, text: filter(parsed.text) } : publicData(parsed, secrets));
    }
  }

  function receive(raw: unknown) {
    if (!raw || typeof raw !== 'object') return;
    const data = raw as Record<string, unknown>;
    const { id } = data;
    if (typeof id !== 'string' || !IdSchema.safeParse(id).success) return;
    if (data.type === 'cancel') {
      active.get(id)?.abort();
      return;
    }
    if (active.has(id) || active.size >= 12) return;
    const controller = new AbortController();
    active.set(id, controller);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(requestTimeoutMs)]);
    function send(response: object) {
      return new Promise<void>((resolve, reject) => {
        if (!child.connected || controller.signal.aborted) return resolve();
        child.send({ id, ...response }, error => error ? reject(error) : resolve());
      });
    }
    void dispatch(data, signal, value => send({ type: 'value', value }))
      .then(() => send({ type: 'end' }), (error: unknown) => {
        if (data.type === 'pulls' && 'number' in data && !signal.aborted && error instanceof Error &&
            'code' in error && error.code === 'invalid_response' && 'detailNotFound' in error && error.detailNotFound === true) {
          return send({ type: 'detail_not_found' });
        }
        if (data.type === 'pulls' && error instanceof Error && 'code' in error && error.code === 'rate_limit') {
          const delay = 'retryAfterMs' in error ? error.retryAfterMs : undefined;
          const until = 'blockedUntil' in error ? error.blockedUntil : undefined;
          return send({
            type: 'rate_limit',
            blockedUntil: typeof until === 'number' && Number.isSafeInteger(until) && until > 0 ? until : undefined,
            retryAfterMs: typeof delay === 'number' && Number.isSafeInteger(delay) && delay >= 0 ? delay : 60_000,
          });
        }
        return send({ type: 'failed' });
      })
      .catch(() => controller.abort()).finally(() => active.delete(id));
  }
  child.on('message', receive);
  return () => {
    child.off('message', receive);
    for (const task of active.values()) task.abort();
    active.clear();
    generations.clear();
  };
}
