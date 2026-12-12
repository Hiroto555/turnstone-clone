import { expect, it } from 'vitest';
import { ProviderEventSchema } from '../src/index.js';

it('preserves the retry delay on rate limits', () => {
  const error = { type: 'error', code: 'rate_limit', retryAfterMs: 3000 };
  expect(ProviderEventSchema.parse(error)).toEqual(error);
});
