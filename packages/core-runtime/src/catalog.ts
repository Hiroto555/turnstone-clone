import { randomUUID } from 'node:crypto';
import {
  BotSchema, GenerationDelegationSchema, HISTORY_BYTES, HISTORY_LIMIT, MessageSchema, RunSchema, ThreadSchema, http,
  type ApiInput, type ApiOutput, type Message, type Run,
} from '@turnstone/shared';
import { Ledger, RuntimeError, hash, mask, turnOrigin } from './database.js';

export const fanoutInputBytes = 256 * 1024;
const runs = `SELECT id, thread_id threadId, bot_id botId, parent_run_id parentRunId, prompt,
  status, attempt, available_at availableAt, result, error_code errorCode, created_at createdAt,
  updated_at updatedAt FROM runs`;
export const delegations = `SELECT parent_run_id parentRunId, child_run_id childRunId,
  parent_generation generation, ordinal, step_key stepKey, created_at createdAt, resolved_at resolvedAt FROM delegations`;
const bots = 'SELECT id, name, instructions, model, provider, created_at createdAt FROM bots';
const threads = 'SELECT id, bot_id botId, created_at createdAt FROM threads';
const messages = `SELECT id, thread_id threadId, run_id runId, role, content, created_at createdAt,
  ${turnOrigin('messages.run_id')} origin FROM messages`;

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
      delegations: this.many(GenerationDelegationSchema, delegations +
        ' WHERE parent_run_id IN (SELECT id FROM runs WHERE thread_id=?) ORDER BY rowid', threadId),
      cursor: Number(this.get('SELECT max(id) id FROM events WHERE thread_id=?', threadId)!.id),
    }), true);
  }

  history(run: Run, reserved = ['', run.prompt]) {
    if (run.parentRunId || this.get('SELECT 1 FROM routine_items WHERE run_id=?', run.id)) return [];
    const turns = Math.floor((HISTORY_LIMIT - reserved.length) / 2);
    const bytes = reserved.reduce((left, text) => left - Buffer.byteLength(text), HISTORY_BYTES);
    if (turns <= 0 || bytes <= 0) return [];
    // Size whole turns in SQLite before loading any message bodies into JS.
    return this.many(MessageSchema, `WITH recent AS (
      SELECT a.run_id, a.rowid AS completed, octet_length(a.content) + octet_length(u.content) AS size
      FROM messages a JOIN messages u ON u.run_id=a.run_id AND u.role='user'
      WHERE a.thread_id=? AND a.role='assistant'
        AND a.rowid < (SELECT rowid FROM messages WHERE run_id=? AND role='user')
        AND ${turnOrigin('a.run_id')}='manual'
      ORDER BY a.rowid DESC LIMIT ?
    ), budget AS (
      SELECT run_id, sum(size) OVER (ORDER BY completed DESC) AS total FROM recent
    ) ${messages} WHERE run_id IN (SELECT run_id FROM budget WHERE total<=?) ORDER BY rowid`,
    run.threadId, run.id, turns, bytes);
  }

  startRun(key: string, input: ApiInput<'startRun'>) {
    const value = http.startRun.input.parse(input);
    return this.once('startRun', key, hash(value), RunSchema, now => {
      const { threadId, prompt, childBotIds } = value;
      const parent = this.enqueue(threadId, this.thread(threadId).botId, { origin: 'manual' }, prompt, now);
      if (!childBotIds) return parent;
      if (childBotIds.includes(parent.botId) || Buffer.byteLength(parent.prompt) * childBotIds.length > fanoutInputBytes)
        throw new RuntimeError('invalid_request');
      for (const [ordinal, id] of childBotIds.entries()) {
        this.bot(id);
        this.run('INSERT INTO manual_delegations VALUES (?,?,?)', parent.id, ordinal, id);
      }
      return parent;
    });
  }

  manualDelegation(run: Run) {
    if (run.parentRunId) return;
    const rows = this.db.prepare(`SELECT ordinal, child_bot_id FROM manual_delegations
      WHERE parent_run_id=? ORDER BY ordinal`).all(run.id);
    if (rows.length) return rows.map(row => ({
      stepKey: 'manual-' + row.ordinal, childBotId: String(row.child_bot_id), prompt: run.prompt,
    }));
  }

  protected enqueue(threadId: string, botId: string, source: { origin: 'manual' | 'routine' } | { parentId: string },
    prompt: string, now: number) {
    const parentId = 'parentId' in source ? source.parentId : null;
    const id = randomUUID();
    const safe = mask(prompt);
    if (!safe.trim() || safe.length > 65536) throw new RuntimeError('invalid_request');
    this.run(`INSERT INTO runs(id,thread_id,bot_id,parent_run_id,prompt,status,available_at,created_at,updated_at)
      VALUES (?,?,?,?,?,'queued',?,?,?)`, id, threadId, botId, parentId, safe, now, now, now);
    const run = this.getRun(id);
    if ('origin' in source) this.message(run, 'user', safe, now, source.origin);
    this.append(threadId, id, now, { type: 'run.status', status: 'queued', errorCode: null });
    return run;
  }

  protected message(run: Run, role: Message['role'], content: string, now: number,
    origin = this.one(MessageSchema.pick({ origin: true }),
      `SELECT ${turnOrigin('runs.id')} origin FROM runs WHERE id=?`, run.id).origin) {
    const message = { id: randomUUID(), runId: run.id, threadId: run.threadId, role, origin, content, createdAt: now };
    this.run('INSERT INTO messages VALUES (?,?,?,?,?,?)', message.id, run.threadId, run.id, role, content, now);
    this.append(run.threadId, run.id, now, { type: 'message.created', message });
  }
}
