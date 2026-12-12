import type { Bot } from '@turnstone/shared';

export const demoPrompt = '【並列委任デモ】新しいチャット機能を、使いやすさと障害復旧の観点からレビューしてください。';

export function demoBots(parentId: string, bots: Bot[]) {
  return bots.filter(bot => bot.id !== parentId && bot.provider === 'mock').slice(0, 2);
}
