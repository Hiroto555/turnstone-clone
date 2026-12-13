import type { ProviderRequest } from '@turnstone/shared';
import { expect, it } from 'vitest';
import { OpenAIProvider } from '../src/openai.js';

const request: ProviderRequest = {
  runId: 'run', model: 'model', messages: [{ role: 'user', content: 'hello' }],
};

async function collect(output: unknown, prefix = '') {
  const completed = { type: 'response.completed', response: { status: 'completed', output } };
  const body = prefix + 'data: ' + JSON.stringify(completed) + '\n\n';
  const provider = new OpenAIProvider({
    apiKey: async () => 'test-key',
    fetch: async () => new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }),
  });
  const events = [];
  for await (const event of provider.stream(request, new AbortController().signal)) events.push(event);
  return events;
}

it.each([null, 'partial', { type: 'message', content: [] }])(
  'rejects non-array output %j instead of marking a partial delta complete', async output => {
    const delta = 'data: {"type":"response.output_text.delta","delta":"partial"}\n\n';
    expect(await collect(output, delta)).toStrictEqual([
      { type: 'delta', text: 'partial' }, { type: 'error', code: 'invalid_response' },
    ]);
  });

it('does not publish input text as a completed assistant answer', async () => {
  const output = [{ type: 'message', content: [{ type: 'input_text', text: 'hello' }] }];
  expect(await collect(output)).toStrictEqual([{ type: 'error', code: 'invalid_response' }]);
});

it('accepts a final-only refusal exactly once', async () => {
  const output = [{ type: 'message', content: [{ type: 'refusal', refusal: 'declined' }] }];
  expect(await collect(output)).toStrictEqual([{ type: 'done', text: 'declined' }]);
});
