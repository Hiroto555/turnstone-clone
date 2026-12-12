import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  IdSchema, ProviderRequestSchema, ProviderEventSchema, PullRequestSchema, RepositorySchema,
  type GitHubReader, type ProviderEvent, type ProviderRequest,
} from '@turnstone/shared';
import { publicData } from './privacy.js';

type Model = 'openai' | 'chatgpt';
interface Approval { provider: Model; runId: string; attempt: number }
export interface Broker extends GitHubReader {
  approve(request: Approval, signal: AbortSignal): Promise<boolean>;
  stream(provider: Model, input: ProviderRequest, signal: AbortSignal): AsyncIterable<ProviderEvent>;
}

// Private fork channel only. Codex login, refresh, logout and turns share the same client in Main.
export function serve(child: ChildProcess, broker: Broker) {
  const active = new Map<string, AbortController>();
  const permits = new Map<string, { provider: Model; hash: string; expires: number }>();

  async function dispatch(data: Record<string, unknown>, signal: AbortSignal, emit: (value: unknown) => Promise<void>) {
    if (data.type === 'pulls') {
      const repository = RepositorySchema.max(256).parse(data.repository);
      if ('number' in data) {
        const number = PullRequestSchema.shape.number.parse(data.number);
        const pr = await broker.get(repository, number, signal);
        signal.throwIfAborted();
        if (pr.repository !== repository || pr.number !== number) throw new Error();
        await emit(publicData(PullRequestSchema.parse({ ...pr, body: '' })));
        return;
      }
      for await (const pr of broker.listOpen(repository, signal)) {
        signal.throwIfAborted();
        if (pr.repository !== repository) throw new Error();
        await emit(publicData(PullRequestSchema.parse({ ...pr, body: '' })));
      }
      return;
    }
    const { provider } = data;
    if (provider !== 'chatgpt' && provider !== 'openai') throw new Error();
    if (data.type === 'approve') {
      const runId = IdSchema.parse(data.runId);
      const { hash, attempt } = data;
      if (typeof attempt !== 'number' || !Number.isSafeInteger(attempt) || attempt < 1 ||
          typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) throw new Error();
      permits.delete(runId);
      const ok = await broker.approve({ provider, runId, attempt }, signal);
      signal.throwIfAborted();
      const now = performance.now();
      for (const [id, permit] of permits) if (permit.expires <= now) permits.delete(id);
      if (ok) permits.set(runId, { provider, hash, expires: now + 30_000 });
      await emit(ok);
      return;
    }
    if (data.type !== 'model') throw new Error();
    const input = ProviderRequestSchema.parse(data.input);
    const permit = permits.get(input.runId);
    permits.delete(input.runId);
    if (permit?.provider !== provider || permit.expires <= performance.now() ||
        permit.hash !== createHash('sha256').update(JSON.stringify(input)).digest('hex')) throw new Error();
    for await (const event of broker.stream(provider, input, signal)) {
      signal.throwIfAborted();
      await emit(ProviderEventSchema.parse(event));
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
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(130_000)]);
    function send(response: object) {
      return new Promise<void>((resolve, reject) => {
        if (!child.connected || controller.signal.aborted) return resolve();
        child.send({ id, ...response }, error => error ? reject(error) : resolve());
      });
    }
    void dispatch(data, signal, value => send({ type: 'value', value }))
      .then(() => send({ type: 'end' }), (error: unknown) => {
        if (data.type === 'pulls' && error instanceof Error && 'code' in error && error.code === 'rate_limit') {
          const delay = 'retryAfterMs' in error ? error.retryAfterMs : undefined;
          return send({ type: 'rate_limit', retryAfterMs:
            typeof delay === 'number' && Number.isSafeInteger(delay) && delay >= 0 ? delay : 60_000 });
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
    permits.clear();
  };
}
