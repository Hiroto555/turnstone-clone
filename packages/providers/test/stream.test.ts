import type { Provider, ProviderRequest } from '@turnstone/shared';
import { expect, it, vi } from 'vitest';
import { HISTORY_LIMIT, MockProvider, OpenAIProvider, portableRequest, ProviderEventSchema } from '../src/index.js';
import { lines } from '../src/http.js';

const input: ProviderRequest = {
  runId: 'run', model: 'model', messages: [{ role: 'user', content: '東京' }],
};
async function collect(provider: Provider, signal = new AbortController().signal) {
  const events = [];
  for await (const event of provider.stream(input, signal)) events.push(ProviderEventSchema.parse(event));
  return events;
}
const apiKey = async () => 'test-key';
const headers = { 'Content-Type': 'text/event-stream; charset=utf-8' };
const delta = ': ping\r\nevent: response.output_text.delta\r\ndata: {"type":"response.output_text.delta",\r\ndata: "delta":"配列[0]"}\r\n\r\n';
const completed = 'data: {"type":"response.completed","response":{"status":"completed"}}\n\n';

it('preserves emoji, CRLF and the following JSON line at every byte boundary', async () => {
  const records = ['{"text":"🚀"}', '{"next":"東京"}'];
  const data = Buffer.from(records.join('\r\n') + '\n');
  for (let i = 0; i <= data.length; i++) {
    const frames = lines((async function* () {
      yield data.subarray(0, i);
      yield data.subarray(i);
    })());
    for (const value of records) expect(await frames.next()).toEqual({ done: false, value });
    await frames.return(undefined);
  }
});

it('rejects the first excess byte before reading again, even inside an emoji', async () => {
  const exact = '🚀'.repeat(1_000_000);
  const frames = lines((async function* () {
    yield Buffer.from(exact + '\n' + exact);
    yield Buffer.from([0xf0]);
    throw new Error('read past cap');
  })());
  expect((await frames.next()).value).toBe(exact);
  await expect(frames.next()).rejects.toMatchObject({ code: 'invalid_response' });
});

it('rejects unfinished UTF-8 at SSE EOF and a multiline event over the byte budget', async () => {
  const part = '🚀'.repeat(510_000);
  for (const body of [
    Buffer.concat([Buffer.from('data: '), Buffer.from('🚀').subarray(0, 3)]),
    Buffer.from('data: {"type":"ping","a":"' + part + '",\ndata: "b":"' + part + '"}\n\n' + delta + completed),
  ]) {
    const driver = new OpenAIProvider({ apiKey, fetch: async () => new Response(body, { headers }) });
    expect(await collect(driver)).toEqual([{ type: 'error', code: 'invalid_response' }]);
  }
});

it('reassembles CRLF, multiline data, and arbitrary UTF-8 split points exactly once', async () => {
  const data = Buffer.from(delta + completed + completed);
  for (let i = 0; i <= data.length; i++) {
    const driver = new OpenAIProvider({ apiKey, fetch: async () => new Response(new ReadableStream({
      start(c) { c.enqueue(data.subarray(0, i)); c.enqueue(data.subarray(i)); c.close(); },
    }), { headers }) });
    expect(await collect(driver)).toEqual([{ type: 'delta', text: '配列[0]' }, { type: 'done', text: '配列[0]' }]);
  }
});

it('keeps only portable roles/text when changing model, account or provider', async () => {
  const history = [
    { role: 'system' as const, content: 'summary' },
    { role: 'assistant' as const, content: 'result', signature: 'private', itemId: 'old' },
    ...input.messages,
  ];
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    expect(init.redirect).toBe('error');
    expect(init.headers).toMatchObject({ Authorization: 'Bearer test-key' });
    return new Response(delta + completed, { headers });
  });
  const driver = new OpenAIProvider({ apiKey, fetch });
  const request = { ...input, messages: history, previous_response_id: 'old', credential: 'private' };
  for await (const event of driver.stream(request, new AbortController().signal)) expect(event.type).not.toBe('error');
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]![0]).toBe('https://api.openai.com/v1/responses');
  expect(JSON.parse(String(fetch.mock.calls[0]![1].body))).toEqual({
    stream: true, store: false, model: 'model', input: [
      history[0], { role: 'assistant', content: 'result' }, ...input.messages,
    ],
  });
});

it('bounds resume work before cloning history; keeps instructions and current input', () => {
  const messages: ProviderRequest['messages'] = new Array(100_000).fill({ role: 'user', content: 'past' });
  messages[0] = { role: 'system', content: 'summary' };
  Object.defineProperty(messages, 1, { get: () => { throw Error('full history read'); } });
  messages.push(...input.messages);
  const result = portableRequest({ ...input, messages });
  expect(result.messages).toHaveLength(HISTORY_LIMIT);
  expect(result.messages[0]).toEqual(messages[0]);
  expect(result.messages.at(-1)).toEqual(input.messages[0]);
  messages.splice(-1, 0, { role: 'assistant', content: '大'.repeat(100_000) });
  expect(portableRequest({ ...input, messages }).messages).toEqual([messages[0], ...input.messages]);
});

it.each([delta, delta + completed.trimEnd(), 'data: broken\n\n', 'data: [DONE]\n\n',
  'data: {"type":"response.incomplete"}\n\n', completed])('rejects incomplete or malformed data %s', async body => {
  const events = await collect(new OpenAIProvider({ apiKey, fetch: async () => new Response(body, { headers }) }));
  expect(events.at(-1)).toEqual({ type: 'error', code: 'invalid_response' });
  expect(events.filter(e => e.type !== 'delta')).toHaveLength(1);
});

it.each([[401, 'auth_required'], [503, 'unavailable'], [429, 'rate_limit'], [400, 'invalid_response']] as const)(
  'normalizes HTTP %i without raw bodies or retries', async (status, code) => {
    const fetch = vi.fn(async () => new Response('private', { status, headers: { 'retry-after': '3' } }));
    expect(await collect(new OpenAIProvider({ apiKey, fetch }))).toEqual([
      { type: 'error', code, ...(status === 429 ? { retryAfterMs: 3000 } : {}) },
    ]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

it('returns only a normalized error when the key store throws with private details', async () => {
  const provider = new OpenAIProvider({ apiKey: async () => { throw new Error('private fixture'); } });
  expect(await collect(provider)).toStrictEqual([{ type: 'error', code: 'unavailable' }]);
});

it('cancels before key lookup or between deltas and bounds stalled credential reads', async () => {
  const get = vi.fn(apiKey);
  expect(await collect(new OpenAIProvider({ apiKey: get }), AbortSignal.abort())).toEqual([{ type: 'error', code: 'cancelled' }]);
  expect(get).not.toHaveBeenCalled();
  const driver = new OpenAIProvider({ apiKey: () => new Promise(() => {}), timeoutMs: 15 });
  expect(await collect(driver)).toEqual([{ type: 'error', code: 'timeout' }]);
  const mock = new MockProvider(() => 'x'.repeat(100));
  const c = new AbortController();
  const stream = mock.stream(input, c.signal);
  expect((await stream.next()).value).toMatchObject({ type: 'delta' });
  c.abort();
  expect((await stream.next()).value).toEqual({ type: 'error', code: 'cancelled' });
  expect((await stream.next()).done).toBe(true);
  expect(await collect(mock)).toEqual(await collect(mock));
});

it('cancels a stalled HTTP body after a partial answer rather than inventing a completion', async () => {
  const cancel = vi.fn();
  const fetch = async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from(delta)); },
    cancel,
  }), { headers });
  const driver = new OpenAIProvider({ apiKey, fetch, timeoutMs: 50 });
  expect(await collect(driver)).toEqual([
    { type: 'delta', text: '配列[0]' }, { type: 'error', code: 'timeout' },
  ]);
  expect(cancel).toHaveBeenCalledTimes(1);
});

it('honors the final response without appending it twice and rejects a mismatched completion', async () => {
  for (const text of ['配列[0]', 'different']) {
    const response = { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }] };
    const body = delta + 'data: ' + JSON.stringify({ type: 'response.completed', response }) + '\n\n';
    const events = await collect(new OpenAIProvider({ apiKey, fetch: async () => new Response(body, { headers }) }));
    expect(events).toEqual([
      { type: 'delta', text: '配列[0]' },
      text === 'different' ? { type: 'error', code: 'invalid_response' } : { type: 'done', text },
    ]);
  }
});
