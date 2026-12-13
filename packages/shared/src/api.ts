import { z } from 'zod';
import { BrainCommitSchema, BrainResultSchema, BrainScopeSchema, BrainSnapshotSchema } from './brain.js';
import {
  BotInputSchema, BotSchema, DelegationSchema, IdSchema, MAX_FANOUT, MessageSchema,
  RunInputSchema, RunSchema, RunStatusSchema, ThreadSchema, TimestampSchema,
} from './domain.js';
import { RoutineInputSchema, RoutineSchema } from './providers.js';

const envelope = z.strictObject({
  id: z.int().positive(),
  threadId: IdSchema,
  createdAt: TimestampSchema,
});
const runEvent = envelope.extend({ runId: IdSchema });

export const RuntimeEventSchema = z.discriminatedUnion('type', [
  envelope.extend({ type: z.literal('thread.created'), thread: ThreadSchema }),
  runEvent.extend({ type: z.literal('run.status'), status: RunStatusSchema, errorCode: IdSchema.nullable() }),
  runEvent.extend({ type: z.literal('run.delta'), attempt: z.int().positive(), text: z.string() }),
  runEvent.extend({ type: z.literal('delegation.created'), delegation: DelegationSchema }),
  runEvent.extend({ type: z.literal('delegation.resolved'), delegation: DelegationSchema }),
  runEvent.extend({ type: z.literal('message.created'), message: MessageSchema }),
]);
export type RuntimeEvent = z.infer<typeof RuntimeEventSchema>;

export const sse = {
  path: '/v1/events',
  method: 'GET',
  contentType: 'text/event-stream',
  cursorHeader: 'Last-Event-ID',
  cursor: z.string().regex(/^(0|[1-9][0-9]*)$/).transform(Number).pipe(z.int().nonnegative()),
  query: z.strictObject({ threadId: IdSchema }),
  event: RuntimeEventSchema,
} as const;

export const ApiErrorSchema = z.strictObject({
  code: z.enum(['invalid_request', 'unauthorized', 'not_found', 'conflict', 'rate_limit', 'internal']),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;
export const idempotencyHeader = 'Idempotency-Key';
const empty = z.strictObject({});
const thread = z.strictObject({ threadId: IdSchema });
const run = z.strictObject({ runId: IdSchema });

export const http = {
  health: { method: 'GET', path: '/v1/health', input: empty, output: z.strictObject({ ok: z.literal(true) }) },
  listBots: { method: 'GET', path: '/v1/bots', input: empty, output: z.array(BotSchema) },
  createBot: { method: 'POST', path: '/v1/bots', input: BotInputSchema, output: BotSchema },
  listThreads: { method: 'GET', path: '/v1/threads', input: empty, output: z.array(ThreadSchema) },
  createThread: {
    method: 'POST', path: '/v1/threads', input: z.strictObject({ botId: IdSchema }), output: ThreadSchema,
  },
  getThread: {
    method: 'GET', path: '/v1/thread', input: thread,
    output: z.strictObject({
      thread: ThreadSchema,
      messages: z.array(MessageSchema),
      runs: z.array(RunSchema),
      delegations: z.array(DelegationSchema),
      cursor: z.int().nonnegative(),
    }),
  },
  startRun: {
    method: 'POST', path: '/v1/runs',
    input: RunInputSchema.extend({
      childBotIds: z.array(IdSchema).min(1).max(MAX_FANOUT)
        .refine(ids => new Set(ids).size === ids.length).optional(),
    }),
    output: RunSchema,
  },
  getRun: { method: 'GET', path: '/v1/runs', input: run, output: RunSchema },
  cancelRun: { method: 'POST', path: '/v1/runs/cancel', input: run, output: RunSchema },
  readBrain: { method: 'GET', path: '/v1/brain', input: BrainScopeSchema, output: BrainSnapshotSchema },
  commitBrain: { method: 'POST', path: '/v1/brain', input: BrainCommitSchema, output: BrainResultSchema },
  listRoutines: { method: 'GET', path: '/v1/routines', input: empty, output: z.array(RoutineSchema) },
  createRoutine: { method: 'POST', path: '/v1/routines', input: RoutineInputSchema, output: RoutineSchema },
  setRoutineEnabled: {
    method: 'POST', path: '/v1/routines/enabled',
    input: z.strictObject({ routineId: IdSchema, enabled: z.boolean() }), output: RoutineSchema,
  },
} as const;

export type Operation = keyof typeof http;
export type ApiInput<K extends Operation> = z.infer<(typeof http)[K]['input']>;
export type ApiOutput<K extends Operation> = z.infer<(typeof http)[K]['output']>;
