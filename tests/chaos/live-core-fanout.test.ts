import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { eventSubscription, RuntimeStore, type RuntimeEvent } from '@turnstone/core-runtime';
import { boot, killAt, profile } from './harness.js';
import { httpReplay } from './live-runtime.js';
import { inspect } from './probe.js';

const worker = new URL('./core-fanout-child.ts', import.meta.url);

test.each(['secondEdge', 'parallel', 'lastCommit'])('Orca: SIGKILL Core at %s and deliver once', async point => {
  const dataDir = profile();
  const store = new RuntimeStore(join(dataDir, 'runtime.sqlite'));
  const bot = { provider: 'mock', model: 'test', instructions: '' } as const;
  const parent = store.createBot('parent', { ...bot, name: 'parent' });
  const steps = ['a', 'b', 'c'].map(key => ({
    childBotId: store.createBot(key, { ...bot, name: key }).id, prompt: key, stepKey: key,
  }));
  const { id: threadId } = store.createThread('thread', { botId: parent.id });
  const { id: root } = store.startRun('run', { threadId, prompt: 'question' });
  store.close();
  const init = { dataDir, root, steps };
  const parallel = point === 'parallel';
  const inserting = point === 'secondEdge';
  await killAt(worker, init, point, async () => {
    const view = inspect(dataDir);
    if (inserting) {
      expect(view.runs).toMatchObject([{ id: root, status: 'running' }]);
      expect(view.delegations).toEqual([]);
      return;
    }
    expect(view.runs.map(r => r.status)).toEqual(parallel
      ? ['waiting_for_child', 'running', 'running', 'succeeded']
      : ['waiting_for_child', 'succeeded', 'succeeded', 'succeeded']);
    expect(view.leases).toHaveLength(parallel ? 2 : 0);
    expect(view.delegations.filter(d => d.resolved === null)).toHaveLength(parallel ? 2 : 1);
    expect(view.messages.map(m => m.role)).toEqual(['user']);
  });
  const stopped = inspect(dataDir);
  const received: RuntimeEvent[] = [];
  const sub = eventSubscription(threadId, event => received.push(event));
  for (let restart = 1; restart <= 2; restart++) {
    await boot(worker, init);
    const saved = inspect(dataDir);
    expect(saved.integrity).toEqual([{ integrity_check: 'ok' }]);
    expect(saved.foreignKeys).toEqual([]);
    expect(saved.leases).toEqual([]);
    expect(saved.runs.slice(0, stopped.runs.length).map(r => r.id)).toEqual(stopped.runs.map(r => r.id));
    const childAttempts = parallel ? [2, 2, 1] : [1, 1, 1];
    expect(saved.runs.map(r => r.attempt)).toEqual([inserting ? 3 : 2, ...childAttempts]);
    expect(saved.runs.every(r => r.status === 'succeeded')).toBe(true);
    expect(saved.delegations).toHaveLength(3);
    expect(saved.delegations.every(d => d.resolved !== null)).toBe(true);
    expect(saved.events.filter(e => e.type === 'delegation.created')).toHaveLength(3);
    expect(saved.events.filter(e => e.type === 'delegation.resolved')).toHaveLength(3);
    expect(saved.events.flatMap(e => e.type === 'run.status' && e.runId === root ? [e.status] : []))
      .toEqual([...(inserting ? ['queued', 'running'] : []),
        'queued', 'running', 'waiting_for_child', 'queued', 'running', 'succeeded']);
    expect(readFileSync(join(dataDir, 'summaries'), 'utf8')).toBe('["result-a","result-b","result-c"]\n');
    expect(saved.messages.filter(m => m.role === 'assistant')).toMatchObject([
      { runId: root, content: 'result-a+result-b+result-c' },
    ]);
    await sub.consume(httpReplay(dataDir, threadId, sub.headers()));
    expect(received).toEqual(saved.events);
    expect(received.filter(e => e.type === 'message.created' && e.message.role === 'assistant')).toHaveLength(1);
  }
});
