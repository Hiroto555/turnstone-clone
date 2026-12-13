import type { Bot, Run } from '@turnstone/shared';
import { useEffect, useRef, useState } from 'react';
import type { WorkspaceBridge } from './bridge.js';
import type { Conversation } from './thread.js';
import { Approval, Avatar, Icon, originLabel, time } from './elements.js';
import { demoBots, demoPrompt } from './parallelDemo.js';
import { DelegatePicker } from './DelegatePicker.js';
import { Tree } from './RunTree.js';

export { Tree };

const providers = { mock: 'ローカル', chatgpt: 'ChatGPT', openai: 'OpenAI API' };

export function Chat({ api, thread, bot, bots, draft, setDraft, showTree = true, selected = [], setSelected, createChildDraft }: {
  api: WorkspaceBridge; thread: Conversation; bot: Bot; bots: Bot[];
  showTree?: boolean;
  draft: string; setDraft(text: string): void;
  selected?: string[]; setSelected?: (ids: string[]) => void;
  createChildDraft?: ((run: Run) => void) | undefined;
}) {
  const [review, setReview] = useState<'draft' | 'demo'>();
  const delegates = demoBots(bot.id, bots);
  const candidates = bots.filter(item => item.id !== bot.id);
  const recipients = candidates.filter(item => selected.includes(item.id));
  const unavailable = recipients.length !== selected.length;
  const tooLarge = selected.length > 0 && new TextEncoder().encode(draft.trim()).length * selected.length > 256 * 1024;
  const ready = !!draft.trim() && !unavailable && !tooLarge;
  const destination = recipients.map(item => item.name + '（' + providers[item.provider] + '）').join('、');
  const external = recipients.some(item => item.provider !== 'mock') || bot.provider !== 'mock';
  const summary = destination && ('委任先 ・ ' + destination + '\n' +
    '選択した全員に同じ依頼を送り、' + bot.name + ' が結果をまとめます。' +
    (external ? '外部への送信には別途承認が必要です。' : '') + '\n\n');
  const [error, setError] = useState(false);
  const composer = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const waiting = thread.runs.findLast(run => run.status === 'waiting_for_child' && !run.parentRunId);
  const children = waiting && thread.runs.filter(run => run.parentRunId === waiting.id);
  const remaining = children?.filter(run => ['running', 'queued', 'waiting_for_child'].includes(run.status));
  const names = remaining?.map(run => bots.find(bot => bot.id === run.botId)?.name).filter(Boolean);
  useEffect(() => {
    if (follow.current && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [thread.messages, thread.drafts, waiting?.id, remaining?.length, showTree]);
  const pending = [...thread.drafts].filter(([id]) => thread.runs.find(r => r.id === id)?.parentRunId === null);
  return <div className={showTree ? 'chat tree-open' : 'chat'}>
    <section className="conversation">
      <div className="log" ref={log} role="log" aria-label="会話" onScroll={e => {
        const { scrollTop, clientHeight, scrollHeight } = e.currentTarget;
        follow.current = scrollHeight - clientHeight - scrollTop < 64;
      }}>
        {!thread.messages.length && <div className="empty">
          <Avatar bot={bot}/><h2>{bot.name} に依頼する</h2>
          <p>{bot.instructions || '新しいスレッドです。最初の依頼を入力してください。'}</p>
        </div>}
        {thread.messages.map(message => {
          const { role, origin, content, createdAt } = message;
          const automatic = role === 'user' && origin === 'routine';
          const style = role === 'user' && origin !== 'manual' ? 'notice' : role;
          return <article className={style} key={message.id}>
            {role === 'assistant' && <Avatar bot={bot}/>}
            <strong>{role === 'assistant' ? bot.name : origin === 'manual' ? 'あなた' : originLabel(origin)}</strong>
            <time>{time(createdAt)}</time>
            {automatic ? <details><summary>自動生成された指示を表示</summary><div>{content}</div></details>
              : <div>{content}</div>}
          </article>;
        })}
        {pending.map(([id, output]) => <article key={id} className="stream">
          <Avatar bot={bot}/><strong>{bot.name} · 生成中</strong><div>{output.text}</div>
        </article>)}
        {waiting && <div className="awaiting" aria-live="polite">
          <Avatar bot={bot}/>
          <div>
            <strong>{bot.name}</strong>
            <p>{names?.length ? names.join('、') + ' からの返答を待っています' : '委任先の結果を確認しています'}</p>
          </div>
        </div>}
      </div>
      {error && <p role="alert">停止できませんでした。実行状態を確認してください。</p>}
      <div className="composer">
        <div className="sender">
          <span className="line" title={providers[bot.provider] + ' · ' + bot.model}>
            {bot.provider === 'mock' && <Icon name="local"/>}
            {bot.provider === 'mock' ? 'ローカルデモ' : providers[bot.provider] + ' · ' + bot.model}
          </span>
          {bot.provider === 'mock' && <button className="small bare" disabled={delegates.length < 2}
            title={delegates.length < 2 ? '他に Mock Bot が 2 体必要です' : delegates.map(item => item.name).join(' ＋ ')}
            onClick={() => setReview('demo')}><Icon name="tree"/>並列委任デモ</button>}
        </div>
        <form className="compose" onSubmit={e => { e.preventDefault(); if (ready) setReview('draft'); }}>
          {!!recipients.length && <div className="recipients" title={destination}>
            <Icon name="tree"/><span className="line">{recipients.map(item => item.name).join('、')} に委任</span>
            <button className="bare" type="button" aria-label="委任先をすべて解除" onClick={() => setSelected?.([])}>
              <Icon name="close"/>
            </button>
          </div>}
          <textarea ref={composer} aria-label="メッセージ" placeholder={bot.name + ' にメッセージを送る…'}
            maxLength={65536} value={draft} rows={3} onChange={e => setDraft(e.target.value)}
            onKeyDown={e => {
              if (!e.nativeEvent.isComposing && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}/>
          {unavailable && <p role="alert">委任先が見つかりません。選び直してください。</p>}
          {tooLarge && <p role="alert">委任先に送る文章の合計が 256 KiB を超えました。内容を短くするか委任先を減らしてください。</p>}
          <div className="toolbar">
            {setSelected && <DelegatePicker bots={candidates} selected={selected} onChange={setSelected}/>}
            <kbd title="Command または Ctrl と Enter で依頼を確認">⌘ ↵</kbd>
            <button className="primary" disabled={!ready}>依頼を確認 <Icon name="arrow"/></button>
          </div>
        </form>
      </div>
      {review && <Approval title={bot.name + ' への依頼'} close={() => setReview(undefined)}
        detail={review === 'demo' ? demoPrompt + '\n\nローカルのみ · ' +
          delegates.map(bot => bot.name).join(' と ') + ' に委任します。' : summary + draft}
        accept={async key => {
          await api.startRun({
            threadId: thread.thread.id, prompt: review === 'demo' ? demoPrompt : draft,
            ...(review === 'draft' && recipients.length && { childBotIds: recipients.map(item => item.id) }),
          }, key);
          follow.current = true;
          if (review === 'draft') {
            setDraft('');
            setSelected?.([]);
          }
        }}/>}
    </section>
    <Tree thread={thread} bots={bots} createChildDraft={createChildDraft} revise={prompt => {
      if (draft && draft !== prompt && !window.confirm('編集中の下書きを隔離された依頼で置き換えますか？')) return;
      setSelected?.([]);
      setDraft(prompt);
      composer.current?.focus();
    }} cancel={id => {
      setError(false);
      void api.cancelRun({ runId: id }, crypto.randomUUID()).catch(() => setError(true));
    }}/>
  </div>;
}
