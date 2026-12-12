import { join } from 'node:path';
import { expect, onTestFinished, test, vi } from 'vitest';
import { RuntimeStore, Worker, type ApprovalRequest } from '@turnstone/core-runtime';
import {
  GitHubPullRequestReader, HISTORY_LIMIT, MockProvider, PullRequestScheduler, ResumableConversation,
} from '@turnstone/providers';
import { PullRequestSchema, type ProviderRequest } from '@turnstone/shared';
import { profile } from './harness.js';
import { routineContracts } from './routine.contract.js';
import type { ScheduleIO, ScheduleTarget } from './routine.js';

class ScheduleStore extends RuntimeStore {
  time = 0;
  protected override now() { return this.time; }

  registrations() {
    return this.db.prepare('SELECT pr_number FROM routine_items').all().map(row => Number(row.pr_number));
  }
}

const profiles = new WeakMap<ScheduleIO, string>();

function schedule(io: ScheduleIO): ScheduleTarget {
  const dir = profiles.get(io) ?? profile();
  profiles.set(io, dir);
  const store = new ScheduleStore(join(dir, 'runtime.sqlite'));
  onTestFinished(() => store.close());
  store.time = io.saved.nextRunAt;
  const { repository, enabled, intervalMs } = io.saved;
  const bot = { instructions: '', model: 'model' };
  const lead = store.createBot('parent', { ...bot, name: 'parent', provider: io.provider.id });
  const child = store.createBot('child', { ...bot, name: 'child', provider: 'openai' });
  const { id: threadId } = store.createThread('thread', { botId: lead.id });
  if (!store.listRoutines().length) {
    for (const message of io.history) {
      if (message.role !== 'user') continue;
      const run = store.startRun(message.id, { threadId, prompt: message.content });
      store.complete(store.claim('prior', run.id)!, 'old answer');
    }
    store.createRoutine('routine', { threadId, repository, enabled, intervalMs, childBotId: child.id });
  }

  function row(value: unknown) {
    const pr = PullRequestSchema.parse(value);
    return { ...pr, state: 'open', user: { login: pr.author },
      created_at: new Date(pr.createdAt).toISOString(), updated_at: new Date(pr.updatedAt).toISOString() };
  }
  const reader = new GitHubPullRequestReader({
    allowedRepositories: () => io.allowed,
    async fetch(url, init) {
      const data = await io.request(init.method!, url.split('?')[0]!);
      return Response.json(Array.isArray(data) ? data.map(row) : row(data));
    },
  });
  const scheduler = new PullRequestScheduler(reader, store.routines);
  const approvals: ApprovalRequest[] = [];
  const reviews: ProviderRequest[] = [];
  const reviewer = new MockProvider(input => {
    reviews.push(input);
    return 'reviewed';
  });
  const startWorker = () => new Worker(store, {
    providers: [io.provider, { id: 'openai', stream: reviewer.stream.bind(reviewer) }],
    async approve(request) {
      approvals.push(request);
      return reader.canRead(repository);
    },
  });

  store.onCommit(events => {
    for (const event of events) {
      if (event.type === 'message.created' && event.message.role === 'assistant')
        io.deliver(event.runId, event.message.content);
    }
  });
  return {
    authorize: (_actor, method, url) => reader.canRead(repository, method, url),
    async tick(now, signal) {
      store.time = now;
      const before = store.getThread(threadId).runs.length;
      await scheduler.tick(now, signal);
      const fresh = store.getThread(threadId).runs.slice(before).filter(run => !run.parentRunId);
      if (!fresh.length) return;
      const worker = startWorker();
      try {
        for (const run of fresh) {
          await vi.waitFor(() => expect(['failed', 'succeeded']).toContain(store.getRun(run.id).status));
        }
      } finally {
        await worker.close();
      }
      for (const run of fresh) {
        const [edge] = store.children(run.id);
        expect(edge!.child.status).toBe('succeeded');
        const review = reviews.find(input => input.runId === edge!.child.id)!;
        expect(review.messages.filter(m => m.role === 'user')).toEqual([{ role: 'user', content: run.prompt }]);
        const decisions = approvals.filter(a => [run.id, edge!.child.id].includes(a.runId));
        expect(decisions.map(a => a.runId)).toEqual([edge!.child.id, run.id]);
        expect(new Set(decisions.map(a => a.id)).size).toBe(2);
      }
      io.completed.clear();
      for (const number of store.registrations()) io.completed.add(number);
      for (const run of fresh) {
        const result = store.getRun(run.id);
        if (result.errorCode) throw new Error(result.errorCode);
      }
    },
  };
}

routineContracts(schedule, io => new ResumableConversation(io));

test.each(['deny parent', 'partial child'])('a saved routine cannot bypass provider approval: %s', async fault => {
  const store = new ScheduleStore(join(profile(), 'runtime.sqlite'));
  onTestFinished(() => store.close());
  const bot = { instructions: '', model: 'model', provider: 'mock' } as const;
  const lead = store.createBot('parent', { ...bot, name: 'parent' });
  const child = store.createBot('child', { ...bot, name: 'child' });
  const { id: threadId } = store.createThread('thread', { botId: lead.id });
  const routine = store.createRoutine('routine', {
    threadId, repository: 'org/project', enabled: true, intervalMs: 60_000, childBotId: child.id,
  });
  expect(store.routines.claim(routine, 60_000)).toBe(true);
  const claimed = { ...routine, nextRunAt: 60_000 };
  expect(store.routines.enqueue(claimed, 42, 'review')).toBe(true);
  const root = store.getThread(threadId).runs[0]!;
  const approvals: ApprovalRequest[] = [];
  const calls: string[] = [];
  const worker = new Worker(store, {
    async approve(request) {
      approvals.push(request);
      return request.runId !== root.id;
    },
    providers: [{
      id: 'mock',
      async *stream({ runId }) {
        calls.push(runId);
        yield { type: 'delta', text: 'review' };
        if (fault !== 'partial child') yield { type: 'done', text: 'review' };
      },
    }],
  });
  try {
    await vi.waitFor(() => expect(store.getRun(root.id).status).toBe('failed'));
  } finally {
    await worker.close();
  }
  const review = store.children(root.id)[0]!.child;
  expect(calls).toEqual([review.id]);
  expect(store.getThread(threadId).messages.filter(m => m.role === 'assistant')).toEqual([]);
  if (fault === 'deny parent') {
    expect(approvals.map(a => a.runId)).toEqual([review.id, root.id]);
    expect(approvals[1]?.schedule).toBe('saved');
    expect(store.getRun(root.id).errorCode).toBe('approval_denied');
    expect(store.routines.enqueue(claimed, 42, 'retry')).toBe(false);
  } else {
    expect(approvals.map(a => a.runId)).toEqual([review.id]);
    expect(review.errorCode).toBe('invalid_response');
    expect(store.routines.enqueue(claimed, 42, 'retry')).toBe(true);
  }
});

test('nuphos #5419: Core resumes from a bounded committed tail without truncating stored messages', async () => {
  const store = new RuntimeStore(join(profile(), 'runtime.sqlite'));
  onTestFinished(() => store.close());
  const bot = store.createBot('bot', { name: 'bot', provider: 'mock', model: 'model', instructions: 'review' });
  const { id: threadId } = store.createThread('thread', { botId: bot.id });
  for (let i = 0; i < 107; i++) {
    const run = store.startRun(String(i), { threadId, prompt: 'turn-' + i });
    store.complete(store.claim('seed', run.id)!, 'answer-' + i);
  }
  const next = store.startRun('next', { threadId, prompt: 'next' });
  const messages = store.getThread(threadId).messages;
  expect(messages).toHaveLength(215);
  expect(store.history(next, [])).toEqual(messages.slice(-HISTORY_LIMIT - 1, -1));
  // The default budget reserves a system message and the fresh request.
  expect(store.history(next)).toEqual(messages.slice(-HISTORY_LIMIT + 1, -1));
  const reply = vi.fn<(input: ProviderRequest) => string>(() => 'reply');
  const worker = new Worker(store, { providers: [new MockProvider(reply)] });
  onTestFinished(() => worker.close());
  await vi.waitFor(() => expect(store.getRun(next.id).result).toBe('reply'));
  const request = reply.mock.calls[0]![0];
  expect(request.messages).toHaveLength(HISTORY_LIMIT);
  expect(request.messages.at(-1)?.content).toBe('next');
  expect(store.getThread(threadId).messages.slice(0, messages.length)).toEqual(messages);
});

test('a revoked repository grant blocks dispatch even while credentials are being loaded', async () => {
  const fetch = vi.fn();
  const allowed = ['org/project'];
  const reader = new GitHubPullRequestReader({
    allowedRepositories: () => allowed, fetch,
    token: async () => { allowed.length = 0; return 'fixture'; },
  });
  await expect(reader.get('org/project', 42, new AbortController().signal))
    .rejects.toMatchObject({ code: 'auth_required' });
  expect(fetch).not.toHaveBeenCalled();
});
