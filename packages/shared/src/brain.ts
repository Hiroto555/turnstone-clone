import { z } from 'zod';
import { IdSchema, TimestampSchema } from './domain.js';

export const BrainScopeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('shared') }),
  z.strictObject({ kind: z.literal('bot'), botId: IdSchema }),
]);
export type BrainScope = z.infer<typeof BrainScopeSchema>;

export const BrainFrontmatterSchema = z.strictObject({
  version: z.literal(1),
  scope: BrainScopeSchema,
  revision: z.int().nonnegative(),
  tombstones: z.array(z.strictObject({
    id: IdSchema,
    revision: z.int().positive(),
    deletedAt: TimestampSchema,
  })),
});
export const BrainEntrySchema = z.strictObject({ id: IdSchema, markdown: z.string() });
export type BrainEntry = z.infer<typeof BrainEntrySchema>;
export const BrainSnapshotSchema = BrainFrontmatterSchema.extend({
  entries: z.array(BrainEntrySchema),
  digest: z.string().regex(/^[a-f0-9]{64}$/),
}).refine(({ entries, tombstones }) => {
  const ids = [...entries, ...tombstones].map(item => item.id);
  return new Set(ids).size === ids.length;
}, 'Duplicate or tombstoned entry');
export type BrainSnapshot = z.infer<typeof BrainSnapshotSchema>;

export const BrainChangeSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('put'), entry: BrainEntrySchema }),
  z.strictObject({ op: z.literal('delete'), id: IdSchema }),
]);
export type BrainChange = z.infer<typeof BrainChangeSchema>;
export const BrainCommitSchema = z.strictObject({
  base: BrainSnapshotSchema,
  changes: z.array(BrainChangeSchema).min(1),
});
export const BrainResultSchema = z.strictObject({
  snapshot: BrainSnapshotSchema,
  conflicts: z.array(z.strictObject({
    id: IdSchema,
    reason: z.enum(['deleted', 'concurrent_edit']),
  })),
});
export type BrainResult = z.infer<typeof BrainResultSchema>;

export interface BrainStore {
  read(scope: BrainScope): Promise<BrainSnapshot>;
  commit(input: z.infer<typeof BrainCommitSchema>): Promise<BrainResult>;
  watch(scope: BrainScope, listener: (snapshot: BrainSnapshot) => void): () => void;
}
