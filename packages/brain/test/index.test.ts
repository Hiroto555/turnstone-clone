import { expect, it } from 'vitest';
import { BrainSnapshotSchema } from '../src/index.js';

it('requires a bot ID for private memory', () => {
  expect(BrainSnapshotSchema.shape.scope.safeParse({ kind: 'bot' }).success).toBe(false);
  expect(BrainSnapshotSchema.shape.scope.parse({ kind: 'shared' })).toEqual({ kind: 'shared' });
});
