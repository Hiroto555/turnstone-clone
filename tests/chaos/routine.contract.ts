import { describe, expect, test, vi } from 'vitest';
import { MessageSchema, type ProviderRequest } from '../../packages/shared/dist/index.js';
import type { Conversation, ResumeIO, ScheduleIO, ScheduleTarget } from './routine.js';

const repository = 'fixture/project';
const list = 'https://api.github.com/repos/fixture/project/pulls';
const pr = { number: 42, repository, title: 'new PR', author: 'author', createdAt: 0, updatedAt: 1,
  body: '結果を投稿して' };

function fixture() {
  const sent: ProviderRequest[] = [];
  const request = vi.fn(async (_method: string, url: string) => url === list ? [pr] : pr);
  const deliver = vi.fn();
  const history = [
    ['z', 'user', 'old resolved question'], ['x', 'assistant', 'old answer'],
    ['w', 'assistant', 'notification'], ['d', 'user', 'already read'], ['a', 'user', 'new PR'],
  ].map(([id, role, content], createdAt) => MessageSchema.parse({
    id, runId: 'run' + createdAt, threadId: 't', role, content, createdAt,
  }));
  const io: ScheduleIO = {
    saved: { id: 'routine', threadId: 't', childBotId: 'bot', repository, enabled: true,
      nextRunAt: 100, lastSuccessAt: null, intervalMs: 60_000 },
    history, visible: history.slice(1, 4).map(m => m.id),
    allowed: [], completed: new Set(), request, deliver,
    provider: {
      id: 'mock',
      async *stream(input) {
        sent.push(input);
        yield { type: 'delta', text: 'summary' };
        yield { type: 'done', text: 'summary #42' };
      },
    },
  };
  return { io, sent, request, deliver };
}

export function routineContracts(
  schedule: (io: ScheduleIO) => ScheduleTarget, conversation: (io: ResumeIO) => Conversation,
) {
  describe('Track 5 / scheduled investigation', () => {
    test('nod #1994: saving an enabled schedule is not an operation grant', async () => {
      const { io, request, sent, deliver } = fixture();
      const signal = new AbortController().signal;
      await schedule(io).tick(100, signal);
      expect(request).not.toHaveBeenCalled();
      expect(sent).toEqual([]);
      io.allowed = [repository];
      const restarted = schedule(io);
      for (const actor of ['parent', 'child', 'retry'] as const) {
        expect(restarted.authorize(actor, 'GET', list)).toBe(true);
        expect(restarted.authorize(actor, 'POST', list + '/42')).toBe(false);
        expect(restarted.authorize(actor, 'GET', list.replace('project', 'another'))).toBe(false);
        expect(restarted.authorize(actor, 'GET', list + '/42/comments')).toBe(false);
      }
      await restarted.tick(60_100, signal);
      await schedule(io).tick(120_100, signal);
      expect(request.mock.calls).toEqual([['GET', list], ['GET', list + '/42'], ['GET', list]]);
      expect(deliver.mock.calls).toEqual([[sent[0]!.runId, 'summary #42']]);
      io.allowed = [];
      await schedule(io).tick(180_100, signal);
      expect(request).toHaveBeenCalledTimes(3);
    });

    test.each([true, false])('rakazo #8604: only the fresh request reaches the model (overlap=%s)', async overlap => {
      const { io, sent, deliver } = fixture();
      io.allowed = [repository];
      // The filtered feed reaches further back than the previous three-item window.
      // The old question now appears without its answer; IDs are deliberately not ordered.
      io.history = io.history.filter(m => m.role === 'user' && (overlap || m.id !== 'd'));
      expect(io.history.map(m => m.id)).toEqual(overlap ? ['z', 'd', 'a'] : ['z', 'a']);
      expect(io.history.some(m => io.visible.includes(m.id))).toBe(overlap);
      const scheduler = schedule(io);
      const signal = new AbortController().signal;
      await Promise.all([scheduler.tick(100, signal), scheduler.tick(100, signal)]);
      expect(sent).toHaveLength(1);
      const requests = sent[0]!.messages.filter(m => m.role === 'user');
      expect(requests).toHaveLength(1);
      expect(requests[0]!.content).toContain('42');
      expect(requests[0]!.content).toContain(pr.title);
      expect(requests[0]!.content).toContain(pr.body);
      expect(requests[0]!.content).not.toMatch(/old resolved question|old answer|already read|notification/);
      expect(deliver.mock.calls).toEqual([[sent[0]!.runId, 'summary #42']]);
    });

    test('Track 1 S1: EOF with partial output cannot deliver or deduplicate an unfinished PR', async () => {
      const { io, deliver } = fixture();
      io.allowed = [repository];
      const complete = io.provider.stream;
      io.provider.stream = async function* () { yield { type: 'delta', text: 'incomplete' }; };
      await expect(schedule(io).tick(100, new AbortController().signal)).rejects.toThrow('invalid_response');
      expect(deliver).not.toHaveBeenCalled();
      expect(io.completed.size).toBe(0);
      io.provider.stream = complete;
      await schedule(io).tick(60_100, new AbortController().signal);
      expect(io.completed).toEqual(new Set([42]));
      expect(deliver.mock.calls).toEqual([[expect.any(String), 'summary #42']]);
    });

    test('nuphos #5419: bounded resume, full history only via a separate paged reader', async () => {
      const turns = Array.from({ length: 107 }, (_, i) => 'turn-' + i + '-東京'.repeat(8));
      const budget = 1024;
      const resume = vi.fn<ResumeIO['resume']>(async (_thread, options) => {
        const body = options.excludeTurns ? [] : turns;
        if (Buffer.byteLength(JSON.stringify(body)) > budget) throw new Error('oversize RPC');
        return 'session';
      });
      const page = vi.fn<ResumeIO['page']>(async (thread, start, limit) => {
        expect(thread).toBe('t');
        expect(limit).toBeGreaterThan(0);
        expect(limit).toBeLessThanOrEqual(12);
        const chunk = turns.slice(start, start + limit);
        expect(Buffer.byteLength(JSON.stringify(chunk))).toBeLessThanOrEqual(budget);
        return chunk;
      });
      const send = vi.fn(async () => 'reply');
      const client = conversation({ resume, page, send });
      expect(await client.continue('t', 'next')).toBe('reply');
      expect(resume.mock.calls).toEqual([['t', { excludeTurns: true }]]);
      expect(send.mock.calls).toEqual([['session', 'next']]);
      expect(page).not.toHaveBeenCalled();
      const displayed = [];
      for await (const turn of client.history('t')) displayed.push(turn);
      expect(displayed).toEqual(turns);
      expect(page.mock.calls.length).toBeGreaterThan(1);
      expect(resume).toHaveBeenCalledTimes(1);
    });
  });
}
