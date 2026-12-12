import { z } from 'zod';

export const IdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const TimestampSchema = z.int().nonnegative();
export const ProviderIdSchema = z.enum(['openai', 'chatgpt', 'mock']);
export type ProviderId = z.infer<typeof ProviderIdSchema>;

export const BotInputSchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
  instructions: z.string().max(32_768),
  provider: ProviderIdSchema,
  model: z.string().trim().min(1).max(128),
});
export const BotSchema = BotInputSchema.extend({ id: IdSchema, createdAt: TimestampSchema });
export type Bot = z.infer<typeof BotSchema>;

export const ThreadSchema = z.strictObject({
  id: IdSchema,
  botId: IdSchema,
  createdAt: TimestampSchema,
});
export type Thread = z.infer<typeof ThreadSchema>;

export const RunStatusSchema = z.enum([
  'queued', 'running', 'waiting_for_child', 'succeeded', 'failed', 'cancelled',
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;
export const transitions: Readonly<Record<RunStatus, readonly RunStatus[]>> = {
  queued: ['running', 'cancelled'],
  running: ['waiting_for_child', 'queued', 'succeeded', 'failed', 'cancelled'],
  waiting_for_child: ['queued', 'failed', 'cancelled'],
  succeeded: [],
  failed: [],
  cancelled: [],
};

export function canTransition(from: RunStatus, to: RunStatus): boolean {
  return transitions[from].includes(to);
}

export const RunInputSchema = z.strictObject({
  threadId: IdSchema,
  prompt: z.string().trim().min(1).max(65_536),
});
export const RunSchema = RunInputSchema.extend({
  id: IdSchema,
  botId: IdSchema,
  parentRunId: IdSchema.nullable(),
  status: RunStatusSchema,
  attempt: z.int().nonnegative(),
  availableAt: TimestampSchema,
  result: z.string().nullable(),
  errorCode: IdSchema.nullable(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});
export type Run = z.infer<typeof RunSchema>;

export const LeaseSchema = z.strictObject({
  runId: IdSchema,
  owner: IdSchema,
  attempt: z.int().positive(),
  heartbeatAt: TimestampSchema,
  expiresAt: TimestampSchema,
}).refine(v => v.expiresAt > v.heartbeatAt);
export type Lease = z.infer<typeof LeaseSchema>;

export const DelegationInputSchema = z.strictObject({
  parentRunId: IdSchema,
  stepKey: IdSchema,
  childBotId: IdSchema,
  prompt: RunInputSchema.shape.prompt,
});
export const MAX_FANOUT = 8;
const legacyDelegation = z.strictObject({
  parentRunId: IdSchema,
  stepKey: IdSchema,
  childRunId: IdSchema,
  createdAt: TimestampSchema,
  resolvedAt: TimestampSchema.nullable(),
});
export const GenerationDelegationSchema = legacyDelegation.extend({
  generation: z.int().positive(),
  ordinal: z.int().min(0).lt(MAX_FANOUT),
});
export type GenerationDelegation = z.infer<typeof GenerationDelegationSchema>;
// A conversation can contain both historical events and new generation-aware snapshots.
export const DelegationSchema = GenerationDelegationSchema.partial({ generation: true, ordinal: true })
  .refine(d => (d.generation === undefined) === (d.ordinal === undefined));
export type Delegation = z.infer<typeof DelegationSchema>;

export const MessageSchema = z.strictObject({
  id: IdSchema,
  runId: IdSchema,
  threadId: IdSchema,
  role: z.enum(['user', 'assistant']),
  // The initiator of the turn, not the role used by the model protocol.
  origin: z.enum(['manual', 'routine', 'unknown']).optional(),
  content: z.string(),
  createdAt: TimestampSchema,
});
export type Message = z.infer<typeof MessageSchema>;

export const IdempotencyKeySchema = z.string().regex(/^[A-Za-z0-9_.:-]{1,256}$/);
export const IdempotencyRecordSchema = z.strictObject({
  scope: z.string().min(1),
  key: IdempotencyKeySchema,
  requestHash: z.string().regex(/^[a-f0-9]{64}$/),
  response: z.json(),
  createdAt: TimestampSchema,
});
export type IdempotencyRecord = z.infer<typeof IdempotencyRecordSchema>;
