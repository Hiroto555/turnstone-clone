import { z } from 'zod';
import { IdSchema, ProviderIdSchema, TimestampSchema } from './domain.js';

export const HISTORY_LIMIT = 64;
export const HISTORY_BYTES = 256 * 1024;
export const MAX_RETRY_AFTER_MS = 24 * 60 * 60 * 1000;

export const ProviderRequestSchema = z.strictObject({
  runId: IdSchema,
  model: z.string().min(1),
  messages: z.array(z.strictObject({
    role: z.enum(['system', 'user', 'assistant']),
    content: z.string(),
  })).min(1),
});
export type ProviderRequest = z.infer<typeof ProviderRequestSchema>;

export const ProviderEventSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('delta'), text: z.string() }),
  z.strictObject({ type: z.literal('done'), text: z.string() }),
  z.strictObject({
    type: z.literal('error'),
    code: z.enum(['auth_required', 'rate_limit', 'timeout', 'cancelled', 'unavailable', 'invalid_response']),
    retryAfterMs: z.int().nonnegative().optional(),
  }),
]);
export type ProviderEvent = z.infer<typeof ProviderEventSchema>;
export interface Provider {
  readonly id: z.infer<typeof ProviderIdSchema>;
  stream(input: ProviderRequest, signal: AbortSignal): AsyncIterable<ProviderEvent>;
}

export const AuthStatusSchema = z.strictObject({
  provider: z.enum(['openai', 'chatgpt', 'github']),
  status: z.enum(['signed_out', 'ready', 'reauth_required', 'unavailable']),
});
export type AuthStatus = z.infer<typeof AuthStatusSchema>;
export interface AuthController {
  status(provider: AuthStatus['provider']): Promise<AuthStatus>;
  signIn(provider: AuthStatus['provider']): Promise<AuthStatus>;
  signOut(provider: AuthStatus['provider']): Promise<AuthStatus>;
}

export const RepositorySchema = z.string().regex(/^[a-zA-Z0-9_-]+\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/);
export const PullRequestSchema = z.strictObject({
  repository: RepositorySchema,
  number: z.int().positive(),
  title: z.string(),
  body: z.string(),
  author: z.string(),
  createdAt: TimestampSchema,
  updatedAt: TimestampSchema,
});
export type PullRequest = z.infer<typeof PullRequestSchema>;
export interface GitHubReader {
  listOpen(repository: string, signal: AbortSignal): AsyncIterable<PullRequest>;
  get(repository: string, number: number, signal: AbortSignal): Promise<PullRequest>;
}

export const RoutineInputSchema = z.strictObject({
  threadId: IdSchema,
  childBotId: IdSchema,
  repository: RepositorySchema,
  intervalMs: z.int().min(60_000),
  enabled: z.boolean(),
});
export const RoutineSchema = RoutineInputSchema.extend({
  id: IdSchema,
  nextRunAt: TimestampSchema,
  lastSuccessAt: TimestampSchema.nullable(),
});
export type Routine = z.infer<typeof RoutineSchema>;
export interface RoutineScheduler {
  tick(now: number, signal: AbortSignal): Promise<void>;
}
