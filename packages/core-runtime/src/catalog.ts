import { randomUUID } from 'node:crypto';
import {
  BotSchema, DelegationSchema, HISTORY_LIMIT, MessageSchema, RunSchema, ThreadSchema, http,
  type ApiInput, type ApiOutput, type Message, type Run,
} from '@turnstone/shared';
import { Ledger, RuntimeError, hash, mask } from './database.js';

const runs = `SELECT id, thread_id threadId, bot_id botId, parent_run_id parentRunId, prompt,
  status, attempt, available_at availableAt, result, error_code errorCode, created_at createdAt,
  updated_at updatedAt FROM runs`;
export const delegations = `SELECT parent_run_id parentRunId, child_run_id childRunId,
  step_key stepKey, created_at createdAt, resolved_at resolvedAt FROM delegations`;
const bots = 'SELECT id, name, instructions, model, provider, created_at createdAt FROM bots';
const threads = 'SELECT id, bot_id botId, created_at createdAt FROM threads';
const messages = 'SELECT id, thread_id threadId, run_id runId, role, content, created_at createdAt FROM messages';

export class Catalog extends Ledger {
  bot(id: string) {
    return this.one(BotSchema, bots + ' WHERE id=?', id);
  }

  listBots() {
    return this.many(BotSchema, bots + ' ORDER BY rowid');
  }

  createBot(key: string, input: ApiInput<'createBot'>) {
    const value = http.createBot.input.parse(input);
    return this.once('createBot', key, hash(value), BotSchema, now => {
      const id = randomUUID();
      this.run('INSERT INTO bots VALUES (?,?,?,?,?,?)', id, mask(value.name), mask(value.instructions),
        value.provider, mask(value.model), now);
      return this.bot(id);
    });
  }

  thread(id: string) {
    return this.one(ThreadSchema, threads + ' WHERE id=?', id);
  }

  listThreads() {
    return this.many(ThreadSchema, threads + ' ORDER BY rowid');
  }

  createThread(key: string, input: ApiInput<'createThread'>) {
    const value = http.createThread.input.parse(input);
    return this.once('createThread', key, hash(value), ThreadSchema, now => {
      const id = randomUUID();
      this.bot(value.botId);
      this.run('INSERT INTO threads VALUES (?,?,?)', id, value.botId, now);
      const thread = this.thread(id);
      this.append(id, null, now, { type: 'thread.created', thread });
      return thread;
    });
  }

  getRun(id: string) {
    return this.one(RunSchema, runs + ' WHERE id=?', id);
  }

  getThread(threadId: string): ApiOutput<'getThread'> {
    return this.transaction(() => ({
      thread: this.thread(threadId),
      messages: this.many(MessageSchema, messages + ' WHERE thread_id=? ORDER BY rowid', threadId),
      runs: this.many(RunSchema, runs + ' WHERE thread_id=? ORDER BY rowid', threadId),
      delegations: this.many(DelegationSchema, delegations +
        ' WHERE parent_run_id IN (SELECT id FROM runs WHERE thread_id=?) ORDER BY rowid', threadId),
      cursor: Number(this.get('SELECT max(id) id FROM events WHERE thread_id=?', threadId)!.id),
    }), true);
  }

  history(run: Run) {
    if (run.parentRunId || this.get('SELECT 1 FROM routine_items WHERE run_id=?', run.id)) return [];
    return this.many(MessageSchema, messages + ` WHERE thread_id=?
      AND rowid < (SELECT rowid FROM messages WHERE run_id=? AND role='user')
      AND EXISTS (SELECT 1 FROM messages AS reply WHERE reply.run_id=messages.run_id AND reply.role='assistant'
        AND reply.rowid < (SELECT rowid FROM messages WHERE run_id=? AND role='user'))
      ORDER BY rowid DESC LIMIT ?`, run.threadId, run.id, run.id, HISTORY_LIMIT).reverse();
  }

  startRun(key: string, input: ApiInput<'startRun'>) {
    const value = http.startRun.input.parse(input);
    return this.once('startRun', key, hash(value), RunSchema, now =>
      this.enqueue(value.threadId, this.thread(value.threadId).botId, null, value.prompt, now));
  }

  protected enqueue(threadId: string, botId: string, parentId: string | null, prompt: string, now: number) {
    const id = randomUUID();
    const safe = mask(prompt);
    if (!safe.trim() || safe.length > 65536) throw new RuntimeError('invalid_request');
    this.run(`INSERT INTO runs(id,thread_id,bot_id,parent_run_id,prompt,status,available_at,created_at,updated_at)
      VALUES (?,?,?,?,?,'queued',?,?,?)`, id, threadId, botId, parentId, safe, now, now, now);
    const run = this.getRun(id);
    if (!parentId) this.message(run, 'user', safe, now);
    this.append(threadId, id, now, { type: 'run.status', status: 'queued', errorCode: null });
    return run;
  }

  protected message(run: Run, role: Message['role'], content: string, now: number) {
    const message = { id: randomUUID(), runId: run.id, threadId: run.threadId, role, content, createdAt: now };
    this.run('INSERT INTO messages VALUES (?,?,?,?,?,?)', message.id, run.threadId, run.id, role, content, now);
    this.append(run.threadId, run.id, now, { type: 'message.created', message });
  }
}
