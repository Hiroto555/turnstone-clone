import {
  ProviderRequestSchema, type Provider, type ProviderEvent, type ProviderRequest,
} from '@turnstone/shared';

type Message = ProviderRequest['messages'][number];
type Failure = Extract<ProviderEvent, { type: 'error' }>;

export class ProviderError extends Error {
  constructor(readonly code: Failure['code'], readonly retryAfterMs?: number) {
    super(code);
  }
}

export function invalid(): never {
  throw new ProviderError('invalid_response');
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Record<string, unknown>;
}

// Core can use this as its DB LIMIT. Never serialize or validate an unbounded transcript.
export const HISTORY_LIMIT = 64;
const maxBytes = 256 * 1024;

export function portableRequest({ runId, model, messages }: ProviderRequest): ProviderRequest {
  const selected: Message[] = [];
  let bytes = 0;
  function include({ role, content }: Message): boolean {
    if (typeof content !== 'string' || content.length > maxBytes - bytes) return false;
    bytes += Buffer.byteLength(content);
    if (bytes > maxBytes) return false;
    selected.push({ role, content });
    return true;
  }
  const system = messages[0]?.role === 'system' ? messages[0] : undefined;
  if (system && !include(system)) invalid();
  for (let i = messages.length - 1; i >= (system ? 1 : 0) && selected.length < HISTORY_LIMIT; i--) {
    if (!include(messages[i]!)) {
      if (i === messages.length - 1) invalid();
      break;
    }
  }
  const ordered = selected.reverse();
  if (system) ordered.unshift(ordered.pop()!);
  const parsed = ProviderRequestSchema.safeParse({ runId, model, messages: ordered });
  if (!parsed.success || model.length > 256) invalid();
  return parsed.data;
}

export function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

export abstract class StreamingProvider implements Provider {
  abstract readonly id: Provider['id'];
  constructor(private readonly timeoutMs = 120_000) {}

  protected abstract generate(request: ProviderRequest, signal: AbortSignal): AsyncGenerator<string, string>;

  async *stream(input: ProviderRequest, signal: AbortSignal): AsyncGenerator<ProviderEvent> {
    const deadline = AbortSignal.timeout(this.timeoutMs);
    const combined = AbortSignal.any([signal, deadline]);
    let source: AsyncGenerator<string, string> | undefined;
    let terminal: ProviderEvent;
    try {
      combined.throwIfAborted();
      source = this.generate(portableRequest(input), combined);
      let size = 0;
      for (;;) {
        combined.throwIfAborted();
        const next = await source.next();
        combined.throwIfAborted();
        if (next.done) {
          if (next.value.length > 2_000_000) invalid();
          terminal = { type: 'done', text: next.value };
          break;
        }
        size += next.value.length;
        if (size > 2_000_000) invalid();
        yield { type: 'delta', text: next.value };
      }
    } catch (cause) {
      const failure = signal.aborted ? new ProviderError('cancelled')
        : deadline.aborted ? new ProviderError('timeout')
        : cause instanceof ProviderError ? cause : new ProviderError('unavailable');
      terminal = { type: 'error', code: failure.code };
      if (failure.retryAfterMs !== undefined) terminal.retryAfterMs = failure.retryAfterMs;
    } finally {
      await source?.return('');
    }
    yield terminal;
  }
}

export class MockProvider extends StreamingProvider {
  readonly id = 'mock';
  constructor(private readonly reply: (request: ProviderRequest) => string =
    request => 'Mock: ' + request.messages.at(-1)!.content) {
    super();
  }

  protected async *generate(request: ProviderRequest) {
    const text = this.reply(request);
    for (const chunk of text.matchAll(/.{1,32}/gsu)) yield chunk[0];
    return text;
  }
}
