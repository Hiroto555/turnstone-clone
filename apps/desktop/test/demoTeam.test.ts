import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { RuntimeStore } from '../../../packages/core-runtime/src/store.js';
import { profile } from '../../../packages/core-runtime/test/fixtures.js';
import type { WorkspaceBridge } from '../src/bridge.js';
import { createDemoTeam } from '../src/demoTeam.js';
import { demoBots } from '../src/parallelDemo.js';

it.each([1, 2, 3, 4])('reuses every committed demo record after losing reply %i and reopening Core', async failAt => {
  const path = join(profile(), 'runtime.sqlite');
  let store = new RuntimeStore(path);
  onTestFinished(() => store.close());
  let replies = 0;
  function reply<T>(value: T) {
    if (++replies === failAt) throw new Error('Lost reply');
    return value;
  }
  const bridge: Pick<WorkspaceBridge, 'createBot' | 'createThread' | 'startRun'> = {
    createBot: async (input, key) => reply(store.createBot(key, input)),
    createThread: async (input, key) => reply(store.createThread(key, input)),
    startRun: vi.fn(),
  };
  const api = bridge as WorkspaceBridge;
  await expect(createDemoTeam(api)).rejects.toThrow('Lost reply');
  expect(store.listBots()).toHaveLength(Math.min(failAt, 3));
  store.close();
  store = new RuntimeStore(path);
  const [team, concurrent] = await Promise.all([createDemoTeam(api), createDemoTeam(api)]);
  expect(concurrent).toEqual(team);
  expect(store.listBots()).toEqual(team.bots);
  expect(team.bots.map(bot => bot.name)).toEqual(['まとめ役', '操作性担当', '復旧担当']);
  expect(team.bots.every(bot => bot.provider === 'mock' && bot.model === 'mock')).toBe(true);
  expect(team.thread.botId).toBe(team.bots[0]!.id);
  expect(demoBots(team.thread.botId, team.bots)).toEqual(team.bots.slice(1));
  expect(store.listThreads()).toEqual([team.thread]);
  expect(store.getThread(team.thread.id)).toMatchObject({ messages: [], runs: [], delegations: [] });
  expect(api.startRun).not.toHaveBeenCalled();
});
