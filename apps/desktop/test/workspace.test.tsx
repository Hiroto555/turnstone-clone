import type { Bot, Run, RuntimeEvent } from '@turnstone/shared';
import { renderToStaticMarkup as render } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { Conflicts, diff } from '../src/Brain.js';
import { Chat, Tree } from '../src/Chat.js';
import { Approval } from '../src/elements.js';
import { ProviderCard } from '../src/Settings.js';
import { PullList, Routines } from '../src/Routines.js';
import { type Conversation, updateThread } from '../src/thread.js';
import type { WorkspaceBridge } from '../src/bridge.js';

const parent: Bot = { id: 'a', name: 'Parent', instructions: 'help', model: 'mock', provider: 'mock', createdAt: 0 };
const child = { ...parent, id: 'b', name: 'Child' };
const bots = [parent, child];
const run: Run = {
  threadId: 't', id: 'r', botId: 'a', parentRunId: null, attempt: 1, status: 'running',
  createdAt: 2, updatedAt: 4, availableAt: 2, prompt: 'review', result: null, errorCode: null,
};
const thread: Conversation = {
  thread: { id: 't', botId: 'a', createdAt: 1 }, messages: [], runs: [run], delegations: [],
  drafts: new Map(), cursor: 3,
};
const delta = { type: 'run.delta', threadId: 't', runId: 'r', id: 5, attempt: 1, text: 'old', createdAt: 3 } as const;
const final: RuntimeEvent = {
  type: 'message.created', id: 18, threadId: 't', runId: 'r', createdAt: 20,
  message: { id: 'm', threadId: 't', runId: 'r', content: 'resolved once', role: 'assistant', createdAt: 20 },
};
const api = {} as WorkspaceBridge;

it.each([
  ['manual', 'あなた', 'user'], ['routine', '定期巡回', 'notice'],
  ['unknown', '送信元不明', 'notice'], [undefined, '送信元不明', 'notice'],
] as const)('attributes identical prompts from %s on the first event and in history', (origin, label, style) => {
  const message = { ...final.message, role: 'user' as const, content: 'identical prompt', origin };
  const show = (state: Conversation) => render(
    <Chat api={api} thread={state} bot={parent} bots={bots} draft="" setDraft={vi.fn()}/>);
  const live = show(updateThread(thread, { ...final, message }));
  expect(live).toEqual(show({ ...thread, messages: [message] }));
  expect(live).toContain(`<article class="${style}"><strong>${label}</strong>`);
  expect(live).toContain('identical prompt');
  if (origin !== 'manual') expect(live).not.toContain('あなた');
  if (origin === 'routine') expect(live).toContain('<details><summary>自動生成された指示を表示</summary>');
});

it('resumes with gaps, isolates thread and attempt, replaces the preview with one durable answer', () => {
  let state = updateThread(thread, delta);
  expect(updateThread(state, delta)).toBe(state);
  expect(updateThread(state, { ...delta, id: 6, threadId: 'other' })).toBe(state);
  state = updateThread(state, { ...delta, id: 8, text: ' text' });
  expect(state.drafts.get('r')?.text).toBe('old text');
  state = updateThread(state, { ...delta, id: 9, attempt: 2, text: 'live preview' });
  state = updateThread(state, { ...delta, id: 10 });
  expect(state.cursor).toBe(10);
  const chat = () => render(<Chat api={api} thread={state} bot={parent} bots={bots} draft="" setDraft={vi.fn()}/>);
  expect(chat()).toContain('live preview');
  expect(chat()).not.toContain('old text');
  state = updateThread(updateThread(state, final), { ...final, id: 19 });
  expect(chat()).not.toContain('live preview');
  expect(chat().match(/resolved once/g)).toHaveLength(1);
  expect(state.drafts.size).toBe(0);
  expect(state.cursor).toBe(19);
});

it('keeps a waiting parent distinct from its child until resolution, including failure', () => {
  const status = { threadId: 't', type: 'run.status', id: 6, runId: 'r',
    createdAt: 4, errorCode: null, status: 'waiting_for_child' } as const;
  const delegation = { parentRunId: 'r', childRunId: 'c', stepKey: 'survey', createdAt: 5, resolvedAt: null };
  let state = updateThread({ ...thread, runs: [run, { ...run, id: 'c', botId: 'b', parentRunId: 'r' }] }, status);
  state = updateThread(state, { ...status, type: 'delegation.created', id: 7, delegation });
  const tree = () => render(<Tree thread={state} bots={bots} cancel={vi.fn()}/>);
  expect(tree()).toMatch(/Parent.*waiting_for_child.*Child.*survey.*running/);
  expect(tree()).not.toContain('failed');
  state = updateThread(state, { ...status, runId: 'c', id: 10, status: 'succeeded' });
  expect(tree()).toMatch(/waiting_for_child.*completed/);
  state = updateThread(state, { ...status, type: 'delegation.resolved', id: 11,
    delegation: { ...delegation, resolvedAt: 10 } });
  expect(state.delegations).toHaveLength(1);
  state = updateThread(state, { ...status, id: 13, status: 'failed', errorCode: 'auth_required' });
  expect(tree()).toMatch(/failed.*再認証/);
});

it('groups siblings by parent and generation in ordinal order despite hydration and resolution order', () => {
  const edges = [
    { parentRunId: 'r', childRunId: 'later', generation: 2, ordinal: 0, stepKey: 'survey' },
    { parentRunId: 'r', childRunId: 'second', generation: 1, ordinal: 1, stepKey: 'check' },
    { parentRunId: 'r', childRunId: 'first', generation: 1, ordinal: 0, stepKey: 'survey' },
    { parentRunId: 'another', childRunId: 'other', generation: 1, ordinal: 0, stepKey: 'check' },
  ].map(edge => ({ ...edge, createdAt: 4, resolvedAt: null }));
  const state = updateThread({
    ...thread, delegations: edges, runs: [run, { ...run, id: 'another' },
      ...edges.map(({ childRunId, parentRunId }) => ({
        ...run, id: childRunId, parentRunId, botId: child.id,
        status: childRunId === 'first' ? 'succeeded' as const : 'cancelled' as const,
      }))],
  }, {
    type: 'delegation.resolved', runId: 'r', threadId: 't', id: 10, createdAt: 9,
    delegation: { parentRunId: 'r', childRunId: 'first', stepKey: 'survey', createdAt: 4, resolvedAt: 9 },
  });
  const markup = render(<Tree thread={state} bots={bots} cancel={vi.fn()}/>);
  expect(markup).toMatch(/実行 another.*第 1 世代.*0 \/ 1 完了.*実行 other.*実行 r/);
  expect(markup).toMatch(/実行 r.*第 1 世代.*1 \/ 2 完了.*実行 first.*completed.*実行 second.*canceled.*第 2 世代.*実行 later/);
});

it('does not stream a child reply into chat even while run metadata is loading', () => {
  const state = updateThread(thread, { ...delta, runId: 'unknown', text: 'child output' });
  const chat = render(<Chat api={api} thread={state} bot={parent} bots={bots} draft="" setDraft={vi.fn()}/>);
  expect(chat).not.toContain('child output');
});

it('explains quarantine and manual resubmission only for the affected run, including after reload', () => {
  const state = updateThread({ ...thread, runs: [run, { ...run, id: 'other', botId: 'b' }] }, {
    type: 'run.status', threadId: 't', id: 6, runId: 'r', createdAt: 5,
    status: 'failed', errorCode: 'poison_pill_quarantined',
  });
  const markup = render(<Tree thread={state} bots={bots} cancel={vi.fn()}/>);
  expect(markup).toMatch(/Child.*停止.*running.*Parent.*badge failed">隔離済み/);
  expect(markup).toMatch(/繰り返し異常終了.*自動再試行を停止.*他の実行は続行できます.*新しい依頼/);
  expect(markup).not.toContain('poison_pill_quarantined');
  expect(markup.match(/<button/g)).toHaveLength(1);
  const reloaded = { ...thread, runs: state.runs, cursor: state.cursor };
  expect(render(<Tree thread={reloaded} bots={bots} cancel={vi.fn()}/>)).toBe(markup);
});

it('shows a bounded approval before side effects; PR markup is inert and body is not displayed', () => {
  const accept = vi.fn();
  const dialog = render(<Approval title="PR" detail="review this" accept={accept} close={vi.fn()}/>);
  expect(accept).not.toHaveBeenCalled();
  expect(dialog).toMatch(/review this.*キャンセル.*承認して実行/);
  const list = render(<PullList pulls={[{ number: 47, repository: 'owner/repo', author: 'bob',
    title: '<script>test</script>', body: 'not for display', createdAt: 5, updatedAt: 7 }]}/>);
  expect(list).toContain('&lt;script&gt;');
  expect(list).not.toMatch(/<script>|not for display/);
  const panel = render(<Routines api={api} thread={updateThread(thread, final)} bots={bots} openChat={vi.fn()}/>);
  expect(panel).toMatch(/読み取り専用.*デモ実行.*Child.*配信履歴.*resolved once/);
});

it('uses stable Brain IDs for edits and shows a recoverable draft instead of resurrecting a deletion', () => {
  const draft = [{ id: 'x', markdown: 'edited' }, { id: 'z', markdown: 'same' }];
  expect(diff([{ id: 'x', markdown: 'before' }, { id: 'y', markdown: 'delete' }, draft[1]!], draft))
    .toEqual([{ op: 'delete', id: 'y' }, { op: 'put', entry: draft[0] }]);
  const banner = render(<Conflicts draft={draft} result={{
    snapshot: { scope: { kind: 'shared' }, digest: 'a'.repeat(64), entries: [], tombstones: [], version: 1, revision: 2 },
    conflicts: [{ id: 'x', reason: 'deleted' }, { id: 'y', reason: 'concurrent_edit' }],
  }}/>);
  expect(banner).toMatch(/role="alert".*削除済み.*edited.*同時編集/);
});

it('offers reauthentication, cancellation and secure import without a key or code field', () => {
  const common = { busy: false, failed: false, action: vi.fn() };
  const expired = render(<ProviderCard {...common} auth={{ provider: 'chatgpt', status: 'reauth_required' }}/>);
  expect(expired).toContain('再ログイン');
  const pending = render(<ProviderCard {...common} busy auth={{ provider: 'chatgpt', status: 'signed_out' }}/>);
  expect(pending).toContain('キャンセル');
  const apiKey = render(<ProviderCard {...common} auth={{ provider: 'openai', status: 'signed_out' }}/>);
  expect(apiKey).toContain('安全に取り込む');
  expect(expired + pending + apiKey).not.toMatch(/<input|<textarea/);
});
