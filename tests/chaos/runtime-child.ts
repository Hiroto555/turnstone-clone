import { randomBytes } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { RuntimeStore, startRuntime } from '@turnstone/core-runtime';
import { MockProvider } from '@turnstone/providers';
import type { Stop } from './runtime.ts';

interface Start { dataDir: string; point?: Stop; now: number }

process.once('message', async ({ dataDir, point, now }: Start) => {
  function stop(at: Stop) {
    if (point !== at) return;
    process.send!(at);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  }

  class Store extends RuntimeStore {
    protected override now() { return now; }
    constructor(path: string) {
      super(path, 100);
      if (point === 'beforeCommit') {
        this.db.function('pause', () => { stop('beforeCommit'); return null; });
        this.db.exec("CREATE TEMP TRIGGER park AFTER INSERT ON events WHEN NEW.type='run.status' " +
          "AND json_extract(NEW.payload,'$.status')='waiting_for_child' BEGIN SELECT pause(); END");
      }
    }
  }

  let root: string;
  let childBotId: string;
  const runtime = await startRuntime({
    dataDir, token: randomBytes(32).toString('hex'), openStore: path => new Store(path),
    delegate: () => ({ childBotId, stepKey: 'review', prompt: 'review #42' }),
    providers: [new MockProvider(({ runId, messages }) => {
      const last = messages.at(-1)!.content;
      if (runId !== root) return last;
      return 'summary: ' + JSON.parse(last.slice(last.indexOf('"')));
    })],
    onCommit(events) {
      for (const event of events) {
        if (event.type === 'delegation.created') stop('delegated');
        if (event.type !== 'run.status') continue;
        if (event.runId !== root && event.status === 'running') stop('claimed');
        if (event.status === 'succeeded') stop(event.runId === root ? 'final' : 'settled');
      }
    },
  });
  const { store } = runtime;
  if (point) {
    const bot = { provider: 'mock', model: 'model', instructions: '' } as const;
    const lead = store.createBot('lead', { ...bot, name: 'lead' });
    childBotId = store.createBot('child', { ...bot, name: 'child' }).id;
    const { id: threadId } = store.createThread('thread', { botId: lead.id });
    root = store.startRun('start', { threadId, prompt: 'investigate' }).id;
  } else {
    childBotId = store.listBots().find(bot => bot.name === 'child')!.id;
    const thread = store.getThread(store.listThreads()[0]!.id);
    root = thread.runs.find(run => !run.parentRunId)!.id;
    // A live lease must be left untouched even on the first automatic sweep.
    const held = thread.runs.some(run => run.status === 'running');
    // Advance the otherwise frozen test clock through a recovered attempt's persisted backoff.
    if (!held) for (const run of thread.runs) {
      if (run.status === 'queued' && run.attempt > 0) now = Math.max(now, run.availableAt);
    }
    do {
      await setImmediate();
      if (held || store.getRun(root).status === 'succeeded') break;
    } while (store.getRun(root).status !== 'failed');
    await runtime.close();
    process.disconnect();
  }
});
