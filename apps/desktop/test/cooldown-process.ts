// Compiled and run in fresh Node processes so no memory survives a GET process restart.
import { join } from 'node:path';
import { RuntimeStore } from '../../../packages/core-runtime/src/store.js';
import { GitHubPullRequestReader, PullRequestScheduler } from '../../../packages/providers/src/index.js';
import { Vault } from '../src/auth.js';

const [directory, adapter, endpoint, phase] = process.argv.slice(2);
let elapsed = 0;
let jump = 0;
const now = () => 1_000_000 + elapsed + jump;
const repository = 'test/synthetic';
const signal = new AbortController().signal;
class Store extends RuntimeStore {
  protected override now() { return now(); }
  items() { return this.db.prepare('SELECT pr_number FROM routine_items ORDER BY pr_number').all().map(r => r.pr_number); }
}
const store = new Store(join(directory!, 'runtime.sqlite'));
const cooldown = adapter === 'vault' ? new Vault(directory!, {} as never).githubCooldown : store.routines.githubCooldown;
const calls: number[] = [];
const pulls = [1, 2, 3, 4, 5, 6].map(number => ({
  number, state: 'open', title: 'PR', user: null, body: null,
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
}));
const reader = new GitHubPullRequestReader({
  now, elapsed: () => elapsed, bootId: 'synthetic-boot', cooldown, token: async () => 'synthetic-token',
  async fetch(url) {
    const number = Number(new URL(url).pathname.split('/').pop()) || 0; // 0 denotes the list.
    calls.push(number);
    if (phase === 'start') {
      if (elapsed === 0 && [2, 4].includes(number)) return new Response(null, { status: 404 });
      if (elapsed === 60_000 && (endpoint === 'list' ? !number : number === 5)) {
        return new Response(null, { status: 429, headers: { 'retry-after': '120' } });
      }
    }
    return Response.json(number ? pulls[number - 1] : pulls);
  },
});
const scheduler = new PullRequestScheduler(reader, store.routines, () => elapsed);
const tick = () => scheduler.tick(now(), signal);
const waits: number[] = [];
function blocked(error: unknown) {
  if (!(error instanceof Error) || !('code' in error) || error.code !== 'rate_limit' ||
    !('retryAfterMs' in error) || typeof error.retryAfterMs !== 'number') throw error;
  waits.push(error.retryAfterMs);
}

if (phase === 'start') {
  const bot = { name: 'Owner', provider: 'mock', instructions: '', model: 'mock' } as const;
  const parent = store.createBot('parent', bot);
  const child = store.createBot('child', bot);
  const { id: threadId } = store.createThread('thread', { botId: parent.id });
  store.createRoutine('watch', { threadId, childBotId: child.id, repository, enabled: true, intervalMs: 60_000 });
  await tick().catch(error => { if (error.code !== 'invalid_response') throw error; });
  elapsed = 60_000;
  await tick().catch(blocked);
} else if (phase === 'early') {
  jump = 8 * 60 * 60_000;
  elapsed = 61_000;
  await tick().catch(blocked);
  elapsed = 179_999;
  await reader.listOpen(repository, signal).next().catch(blocked);
  await reader.get(repository, 5, signal).catch(blocked);
} else {
  elapsed = 180_000;
  await tick();
  await tick();
}
const { nextRunAt, lastSuccessAt } = store.listRoutines()[0]!;
console.log(JSON.stringify({ calls, waits, items: store.items(), nextRunAt, lastSuccessAt }));
store.close();
