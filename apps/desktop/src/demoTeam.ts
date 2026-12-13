import type { Bot, Thread } from '@turnstone/shared';
import type { WorkspaceBridge } from './bridge.js';

const roles = [
  ['lead', 'まとめ役', '操作性と復旧性のレビューを一つの回答にまとめます。'],
  ['usability', '操作性担当', '依頼を送る前に内容や操作を確認できるか調べます。'],
  ['recovery', '復旧担当', '切断から復帰した後も会話を続けられるか調べます。'],
] as const;

export async function createDemoTeam(api: WorkspaceBridge): Promise<{ bots: Bot[]; thread: Thread }> {
  // The demo assigns roles in creation order. Reuse the same per-profile
  // receipts even when a previous attempt committed but lost the IPC reply.
  const bots: Bot[] = [];
  for (const [role, name, instructions] of roles) {
    bots.push(await api.createBot({ name, instructions, provider: 'mock', model: 'mock' }, 'demo-team:v1:' + role));
  }
  const thread = await api.createThread({ botId: bots[0]!.id }, 'demo-team:v1:thread');
  return { bots, thread };
}
