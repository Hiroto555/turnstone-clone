import type { ProviderRequest } from '@turnstone/shared';
import { bodyChunks, checkStatus, lines, MAX_FRAME_BYTES, parseJson, type HttpClient } from './http.js';
import { abortable, invalid, object, ProviderError, StreamingProvider } from './stream.js';

async function* events(body: AsyncIterable<Uint8Array>) {
  let data = '';
  let bytes = 0;
  for await (const line of lines(body)) {
    if (!line && data) {
      yield object(parseJson(data));
      data = '';
      bytes = 0;
    } else if (line.startsWith('data:')) {
      const part = line.slice(5) + '\n';
      bytes += Buffer.byteLength(part);
      if (bytes > MAX_FRAME_BYTES) invalid();
      data += part;
    }
  }
}

export interface OpenAIOptions {
  apiKey: () => Promise<string | null>;
  fetch?: HttpClient;
  timeoutMs?: number;
}

export class OpenAIProvider extends StreamingProvider {
  readonly id = 'openai';
  constructor(private readonly options: OpenAIOptions) {
    super(options.timeoutMs);
  }

  protected async *generate({ model, messages }: ProviderRequest, signal: AbortSignal) {
    const key = await abortable(this.options.apiKey(), signal);
    if (!key) throw new ProviderError('auth_required');
    signal.throwIfAborted();
    const response = await abortable((this.options.fetch ?? fetch)('https://api.openai.com/v1/responses', {
      method: 'POST', signal, redirect: 'error',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({ model, input: messages, stream: true, store: false }),
    }), signal);
    checkStatus(response);
    if (!response.body || response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'text/event-stream') {
      void response.body?.cancel().catch(() => {});
      invalid();
    }
    let text = '';
    for await (const event of events(bodyChunks(response, signal))) {
      if (typeof event.type !== 'string') invalid();
      switch (event.type) {
        case 'response.output_text.delta':
        case 'response.refusal.delta':
          if (typeof event.delta !== 'string') invalid();
          text += event.delta;
          yield event.delta;
          break;
        case 'response.completed': {
          const result = object(event.response);
          if (result.status !== 'completed') invalid();
          if (result.output !== undefined) {
            if (!Array.isArray(result.output)) invalid();
            let final = '';
            for (const item of result.output.map(object)) {
              if (item.type !== 'message') continue;
              if (!Array.isArray(item.content)) invalid();
              for (const part of item.content.map(object)) {
                if (part.type !== 'output_text' && part.type !== 'refusal') invalid();
                const value = part.type === 'refusal' ? part.refusal : part.text;
                if (typeof value !== 'string') invalid();
                final += value;
              }
            }
            if (text && text !== final) invalid();
            text = final;
          }
          return text || invalid();
        }
        case 'response.failed':
        case 'error': {
          const code = event.type === 'error' ? event.code : object(object(event.response).error).code;
          if (code === 'rate_limit_exceeded') throw new ProviderError('rate_limit');
          if (code === 'invalid_api_key') throw new ProviderError('auth_required');
          if (code === 'server_error') throw new ProviderError('unavailable');
          invalid();
          break;
        }
        case 'response.incomplete': invalid();
      }
    }
    return invalid();
  }
}
