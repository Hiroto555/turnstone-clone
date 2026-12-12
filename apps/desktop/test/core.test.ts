import { fork, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { build } from 'vite';
import { expect, it, onTestFinished, vi } from 'vitest';
import { serve, type Broker } from '../src/broker.js';
import { callCore } from '../src/runtime.js';

it('rejects missing, changed and reused model approvals on the private channel', async () => {
  const events = new EventEmitter();
  const child = Object.assign(events, {
    connected: true,
    send(message: { type: string; id: string }, sent: () => void) {
      if (message.type !== 'value') events.emit(message.id, message.type);
      sent();
    },
  });
  const stream = vi.fn<Broker['stream']>(async function* () {
    yield { type: 'done', text: 'OK' } as const;
  });
  const dispose = serve(child as unknown as ChildProcess, {
    approve: async () => true, stream, listOpen: vi.fn(), get: vi.fn(),
  });
  async function request(data: object) {
    const id = randomUUID();
    const reply = once(events, id);
    events.emit('message', { id, provider: 'openai', ...data });
    return (await reply)[0];
  }
  const input = { runId: 'r', model: 'model', messages: [{ role: 'user', content: 'hi' }] };
  const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  const approve = { type: 'approve', hash, runId: input.runId, attempt: 1 };
  const turn = { type: 'model', input };
  expect(await request(turn)).toBe('failed');
  expect(await request(approve)).toBe('end');
  expect(await request({ ...turn, input: { ...input, model: 'different' } })).toBe('failed');
  expect(await request(turn)).toBe('failed');
  expect(await request(approve)).toBe('end');
  expect(await request(turn)).toBe('end');
  expect(await request(turn)).toBe('failed');
  expect(stream).toHaveBeenCalledOnce();
  dispose();
});

it('connects file Brain, per-attempt consent and scheduled child delivery through a real fork', async () => {
  const directory = mkdtempSync(join(import.meta.dirname, '.fork-'));
  onTestFinished(() => rmSync(directory, { recursive: true, force: true }));
  // CI runs tests before building the sibling packages.
  const root = resolve(import.meta.dirname, '..');
  await build({
    root, configFile: false, logLevel: 'error',
    resolve: { alias: [
      { find: /^\.\.\/\.\.\/\.\.\/packages\/(brain|core-runtime|providers)\/dist\/index\.js$/,
        replacement: resolve(root, '../../packages/$1/src/index.ts') },
    ] },
    ssr: { noExternal: ['yaml'] },
    build: { ssr: join(root, 'src/core.mjs'), outDir: directory, emptyOutDir: false,
      rolldownOptions: { output: { entryFileNames: 'core.mjs' } } },
  });
  const child = fork(join(directory, 'core.mjs'), [], { execArgv: [], silent: true });
  const exit = once(child, 'exit');
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit;
  });
  const approvals: string[] = [];
  const calls: string[] = [];
  let limitedAt = 0;
  const broker: Broker = {
    async approve({ provider }) {
      approvals.push(provider);
      return approvals.length > 1;
    },
    async *stream(provider, input) {
      calls.push(provider + ':' + JSON.stringify(input.messages));
      yield { type: 'delta', text: provider };
      yield { type: 'done', text: provider + ' answer' };
    },
    async *listOpen(repository) {
      yield { repository, number: 1, title: 'List only', author: 'A', body: 'private body', createdAt: 1, updatedAt: 2 };
    },
    async get(repository, number) {
      if (repository === 'example/limited') {
        await new Promise(resolve => setTimeout(resolve, 40));
        limitedAt = Date.now();
        throw Object.assign(new Error('private'), { code: 'rate_limit', retryAfterMs: 300_000 });
      }
      return { repository, number, title: 'Title', author: 'A', body: 'private body', createdAt: 1, updatedAt: 2 };
    },
  };
  const dispose = serve(child, broker);
  const token = randomBytes(32).toString('hex');
  child.send({ type: 'start', token, dataDir: directory });
  const [ready] = await Promise.race([once(child, 'message'), exit]);
  expect(ready).toMatchObject({ type: 'ready', port: expect.any(Number) });
  const endpoint = { token, port: ready.port };
  const base = await callCore(endpoint, 'readBrain', [{ kind: 'shared' }]);
  await callCore(endpoint, 'commitBrain', [{ base, changes: [
    { op: 'put', entry: { id: 'shared', markdown: 'Shared context' } },
  ] }, 'memory']);
  expect(readFileSync(join(directory, 'brain/shared.md'), 'utf8')).toContain('Shared context');
  const input = { name: 'main', model: 'example', instructions: '', provider: 'openai' };
  const parent = await callCore(endpoint, 'createBot', [input, 'parent']);
  const sub = await callCore(endpoint, 'createBot', [{ ...input, provider: 'chatgpt' }, 'child']);
  const { id: threadId } = await callCore(endpoint, 'createThread', [{ botId: parent.id }, 'thread']);
  const run = await callCore(endpoint, 'startRun', [{ threadId, prompt: 'Denied turn' }, 'deny']);
  await vi.waitFor(async () => {
    expect(await callCore(endpoint, 'getRun', [{ runId: run.id }])).toMatchObject({ errorCode: 'approval_denied' });
  }, { timeout: 5000 });
  expect(calls).toHaveLength(0);
  await callCore(endpoint, 'createRoutine', [{
    threadId, childBotId: sub.id, repository: 'example/repo', enabled: true, intervalMs: 60_000,
  }, 'watch']);
  await vi.waitFor(async () => {
    const state = await callCore(endpoint, 'getThread', [{ threadId }]);
    expect(state.delegations).toHaveLength(1);
    expect(state.messages.filter(message => message.role === 'assistant'))
      .toMatchObject([{ content: 'openai answer' }]);
  }, { timeout: 5000 });
  expect(approvals).toEqual(['openai', 'chatgpt', 'openai']);
  expect(calls).toHaveLength(2);
  expect(calls[0]).toMatch(/chatgpt:.*Shared context.*Title/);
  expect(calls[1]).toContain('chatgpt answer');
  expect(calls.join()).not.toMatch(/private body|Denied turn/);
  const now = Date.now();
  const limited = await callCore(endpoint, 'createRoutine', [{
    threadId, childBotId: sub.id, repository: 'example/limited', enabled: true, intervalMs: 60_000,
  }, 'limited']);
  await vi.waitFor(async () => {
    const list = await callCore(endpoint, 'listRoutines', [{}]);
    expect(limitedAt).toBeGreaterThan(now);
    expect(list.find(item => item.id === limited.id)?.nextRunAt).toBeGreaterThanOrEqual(limitedAt + 300_000);
  }, { timeout: 5000 });
  child.send({ type: 'stop' });
  expect(await exit).toEqual([0, null]);
  dispose();
}, 20_000);
