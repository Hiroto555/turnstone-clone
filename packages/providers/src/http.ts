import { MAX_RETRY_AFTER_MS } from '@turnstone/shared';
import { abortable, invalid, ProviderError } from './stream.js';

export type HttpClient = (url: string, init: RequestInit) => Promise<Response>;

export function checkStatus(response: Response, now = Date.now()): void {
  if (response.ok) return;
  void response.body?.cancel().catch(() => {});
  const { status, headers } = response;
  const retry = headers.get('retry-after');
  const exhausted = headers.get('x-ratelimit-remaining') === '0';
  if (status === 429 || (status === 403 && (retry || exhausted))) {
    const wait = retry && /^\d+(\.\d+)?$/.test(retry)
      ? Math.ceil(Number(retry) * 1000) : Date.parse(retry ?? '') - now;
    const reset = exhausted ? Number(headers.get('x-ratelimit-reset')) * 1000 - now : 0;
    const delay = Math.max(0, wait || 0, reset || 0);
    throw new ProviderError('rate_limit', Math.min(MAX_RETRY_AFTER_MS, Math.ceil(delay) || 60_000));
  }
  if (status === 401 || status === 403) throw new ProviderError('auth_required');
  if (status === 408 || status === 504) throw new ProviderError('timeout');
  if (status >= 500) throw new ProviderError('unavailable');
  invalid();
}

export function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { invalid(); }
}

export async function* bodyChunks(response: Response, signal: AbortSignal) {
  if (!response.body) invalid();
  const reader = response.body.getReader();
  try {
    for (;;) {
      signal.throwIfAborted();
      const chunk = await abortable(reader.read(), signal);
      if (chunk.done) return;
      yield chunk.value;
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export const MAX_FRAME_BYTES = 4_000_000;

// Bound the wire bytes before decoding. LF cannot occur inside a UTF-8 sequence.
export async function* lines(chunks: AsyncIterable<Uint8Array>, emptyStream: 'invalid_response' | 'unavailable' = 'invalid_response') {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  let bytes = 0;
  let received = false;
  for await (const chunk of chunks) {
    if (chunk.length) received = true;
    for (let start = 0; start < chunk.length;) {
      const lf = chunk.indexOf(10, start);
      bytes += (lf < 0 ? chunk.length : lf) - start;
      if (bytes > MAX_FRAME_BYTES) invalid();
      const end = lf < 0 ? chunk.length : lf + 1;
      try { pending += decoder.decode(chunk.subarray(start, end), { stream: true }); } catch { invalid(); }
      if (lf < 0) break;
      yield pending.slice(0, pending.endsWith('\r\n') ? -2 : -1);
      pending = '';
      bytes = 0;
      start = end;
    }
  }
  // Neither protocol allows EOF in place of a terminal event, even at a character boundary.
  throw new ProviderError(received ? 'invalid_response' : emptyStream);
}
