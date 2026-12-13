import process from 'node:process';
import { EventEmitter, on } from 'node:events';
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ProviderEventSchema, PullRequestSchema } from '@turnstone/shared';
import { RuntimeStore, manualMockSummary, startRuntime } from '../../../packages/core-runtime/dist/index.js';
import { createBrainStore } from '../../../packages/brain/dist/index.js';
import {
  GitHubCooldownError, GitHubDetailNotFoundError, ProviderError, PullRequestScheduler,
} from '../../../packages/providers/dist/index.js';
import { demoBots, demoPrompt } from './parallelDemo.js';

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
      if (operation.type === 'pulls' && 'number' in operation && response.type === 'detail_not_found') {
        throw new GitHubDetailNotFoundError();
      }
      if (operation.type === 'pulls' && response.type === 'rate_limit' &&
          Number.isSafeInteger(response.retryAfterMs) && response.retryAfterMs >= 0) {
        if (Number.isSafeInteger(response.blockedUntil) && response.blockedUntil > 0) {
          throw new GitHubCooldownError(response.retryAfterMs, response.blockedUntil);
        }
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

// Worker passes the same, attempt-local signal to approve and stream.
const permits = new WeakMap();

function model(provider) {
  return {
    id: provider,
    async *stream(input, signal) {
      signal.throwIfAborted();
      const permit = permits.get(signal);
      permits.delete(signal);
      if (!permit || permit.provider !== provider || permit.runId !== input.runId) throw new Error('approval_required');
      for await (const event of request({ type: 'model', ...permit, input }, signal)) {
        yield ProviderEventSchema.parse(event);
      }
    },
  };
}

async function approve({ id: approvalId, runId, action, inputHash, attempt }, signal) {
  if (action === 'provider:mock') return true; // No external action.
  if (!['provider:chatgpt', 'provider:openai'].includes(action)) return false;
  const provider = action.slice('provider:'.length);
  const binding = { approvalId, provider, runId, attempt, operation: action, hash: inputHash };
  for await (const permit of request({ type: 'approve', ...binding }, signal)) {
    signal.throwIfAborted();
    if (!Number.isFinite(permit?.expires) || !Object.entries(binding).every(([key, value]) => permit[key] === value)) {
      return false;
    }
    permits.set(signal, { ...binding, expires: permit.expires });
    return true;
  }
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

const reviews = [
  { stepKey: 'usability', prompt: '使いやすさをレビュー', result: '操作性：送信前に依頼内容を確認できます。' },
  { stepKey: 'recovery', prompt: '障害復旧をレビュー', result: '復旧性：再接続後も会話の続きを表示できます。' },
];

let store;
function delegate(run) {
  if (run.prompt !== demoPrompt || store.bot(run.botId).provider !== 'mock') return;
  const bots = demoBots(run.botId, store.listBots());
  if (bots.length !== reviews.length) return;
  return reviews.map(({ stepKey, prompt }, i) => ({ stepKey, prompt, childBotId: bots[i].id }));
}

const mock = {
  id: 'mock',
  async *stream(input, signal) {
    const run = store.getRun(input.runId);
    const summary = manualMockSummary(store, run);
    let text = summary ?? input.messages.at(-1).content;
    if (run.parentRunId) {
      const parent = store.getRun(run.parentRunId);
      const review = parent.prompt === demoPrompt && !store.manualDelegation(parent)
        && reviews.find(item => item.prompt === run.prompt);
      if (review) {
        // Stagger local responses so the partial join is visible and cancellable.
        await delay(review.stepKey === 'usability' ? 5000 : 3000, undefined, { signal });
        text = review.result;
      }
    } else if (!summary && run.prompt === demoPrompt) {
      const children = store.summaryChildren(run.id);
      text = children.length
        ? ['レビュー結果', ...children.map(({ child }) => child.result)].join('\n')
        : '委任先の Mock Bot を 2 体作成してください。';
    }
    yield { type: 'delta', text };
    yield { type: 'done', text };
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
      openStore(path, leaseMs) {
        const mainPid = Number(process.env.TURNSTONE_MAIN_PID ?? process.ppid);
        store = new RuntimeStore(path, leaseMs, { mainPid });
        return store;
      },
      delegate,
      providers: [mock, model('openai'), model('chatgpt')],
      scheduler: store => new PullRequestScheduler(reader, store),
    });
    const { port } = await runtime;
    if (!stopping) process.send({ type: 'ready', port });
  } catch {
    process.exitCode = 1;
    await stop();
  }
});
