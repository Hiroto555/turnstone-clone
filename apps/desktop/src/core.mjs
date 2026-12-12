import process from 'node:process';
import { EventEmitter, on } from 'node:events';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { ProviderEventSchema, PullRequestSchema } from '@turnstone/shared';
import { startRuntime } from '../../../packages/core-runtime/dist/index.js';
import { createBrainStore } from '../../../packages/brain/dist/index.js';
import { ProviderError, PullRequestScheduler } from '../../../packages/providers/dist/index.js';

const replies = new EventEmitter();
async function* request(operation, signal) {
  signal.throwIfAborted();
  const id = randomUUID();
  const events = on(replies, id, { signal });
  try {
    process.send({ ...operation, id });
    for await (const [response] of events) {
      signal.throwIfAborted();
      if (response.type === 'end') return;
      if (operation.type === 'pulls' && response.type === 'rate_limit' &&
          Number.isSafeInteger(response.retryAfterMs) && response.retryAfterMs >= 0) {
        throw new ProviderError('rate_limit', response.retryAfterMs);
      }
      if (response.type !== 'value') throw new Error('operation_failed');
      yield response.value;
    }
  } finally {
    await events.return();
    if (process.connected) process.send({ type: 'cancel', id });
  }
}

function model(provider) {
  return {
    id: provider,
    async *stream(input, signal) {
      for await (const event of request({ type: 'model', provider, input }, signal)) {
        yield ProviderEventSchema.parse(event);
      }
    },
  };
}

async function approve({ runId, action, inputHash, attempt }, signal) {
  if (action === 'provider:mock') return true; // No external action.
  if (!['provider:chatgpt', 'provider:openai'].includes(action)) return false;
  const provider = action.slice('provider:'.length);
  const op = { type: 'approve', provider, runId, attempt, hash: inputHash };
  for await (const accepted of request(op, signal)) return accepted === true;
  return false;
}

const reader = {
  async get(repository, number, signal) {
    for await (const pr of request({ type: 'pulls', repository, number }, signal)) {
      return PullRequestSchema.parse(pr);
    }
    throw new Error('missing_pull_request');
  },
  async *listOpen(repository, signal) {
    for await (const pr of request({ type: 'pulls', repository }, signal)) {
      yield PullRequestSchema.parse(pr);
    }
  },
};

let runtime;
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  try {
    await (await runtime)?.close();
  } catch {
    process.exitCode = 1;
  } finally {
    if (process.connected) process.disconnect();
  }
}

if (!process.send) throw new Error('ipc_required');
process.once('disconnect', stop);
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
process.on('message', async message => {
  if (!message || typeof message !== 'object' || stopping) return;
  if (message.type === 'stop') return stop();
  if (typeof message.id === 'string') {
    if (/^[0-9a-f-]{36}$/.test(message.id)) replies.emit(message.id, message);
    return;
  }
  if (message.type !== 'start' || runtime) return;
  try {
    const { dataDir, token } = message;
    if (!isAbsolute(dataDir) || typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) throw new Error();
    runtime = startRuntime({
      dataDir, token, brain: createBrainStore(dataDir), approve,
      providers: [model('openai'), model('chatgpt')],
      scheduler: store => new PullRequestScheduler(reader, store),
    });
    const { port } = await runtime;
    if (!stopping) process.send({ type: 'ready', port });
  } catch {
    process.exitCode = 1;
    await stop();
  }
});
