import { expect, it } from 'vitest';
import { readSchema } from '../src/index.js';

it('loads the canonical schema from the shared package', () => {
  expect(readSchema()).toContain('PRAGMA journal_mode = WAL');
});
