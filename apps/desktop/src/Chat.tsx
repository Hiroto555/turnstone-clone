import type { Bot, Run } from '@turnstone/shared';
import { useEffect, useRef, useState } from 'react';
import type { WorkspaceBridge } from './bridge.js';
import type { Conversation } from './thread.js';
import { Approval, Avatar, Badge, Icon, time } from './elements.js';

export function Tree({ thread, bots, cancel }: {
  thread: Conversation; bots: Bot[]; cancel: (id: string) => void;
}) {
  const children = new Map<string | null, Run[]>();
  for (const run of thread.runs) {
    const group = children.get(run.parentRunId) ?? [];
    group.push(run);
    children.set(run.parentRunId, group);
  }
  const render = (run: Run) => {
    const step = thread.delegations.find(d => d.childRunId === run.id);
    return <li key={run.id}>
      <div className="row"><strong>{bots.find(bot => bot.id === run.botId)?.name ?? run.botId}</strong>
        {['queued', 'running', 'waiting_for_child'].includes(run.status) &&
          <button className="small" onClick={() => cancel(run.id)}>停止</button>}
      </div>
      <p className="line" title={run.prompt}>{step?.stepKey ?? run.prompt}</p>
      <small title={run.id}>実行 {run.id.slice(0, 8)}</small>
      {run.status === 'failed' && run.errorCode === 'poison_pill_quarantined' ? <>
        <span className="badge failed">隔離済み</span>
        <p>この実行中に Core が繰り返し異常終了したため、自動再試行を停止しました。
          他の実行は続行できます。再試行する場合は、内容を見直して新しい依頼として送信してください。</p>
      </> : <>
        <Badge status={run.status}/>
        {run.errorCode && <small>{run.errorCode === 'auth_required' ?
          '接続設定から再認証してください' : run.errorCode}</small>}
      </>}
      {children.has(run.id) && <ol>{children.get(run.id)!.map(render)}</ol>}
    </li>;
  };
  return <aside className="tree">
    <h3><Icon name="tree"/>実行ツリー</h3>
    {thread.runs.length ? <ol>{children.get(null)?.reverse().map(render)}</ol>
      : <p>実行すると、親 Bot と委任先の進捗がここに表示されます。</p>}
  </aside>;
}

export function Chat({ api, thread, bot, bots, draft, setDraft }: {
  api: WorkspaceBridge; thread: Conversation; bot: Bot; bots: Bot[];
  draft: string; setDraft(text: string): void;
}) {
  const [review, setReview] = useState(false);
  const [error, setError] = useState(false);
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useEffect(() => {
    if (follow.current && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [thread.messages, thread.drafts]);
  const pending = [...thread.drafts].filter(([id]) => !thread.runs.find(r => r.id === id)?.parentRunId);
  return <div className="chat">
    <section className="conversation">
      <div className="log" ref={log} role="log" aria-label="会話" onScroll={e => {
        const { scrollTop, clientHeight, scrollHeight } = e.currentTarget;
        follow.current = scrollHeight - clientHeight - scrollTop < 64;
      }}>
        {!thread.messages.length && <div className="empty">
          <Avatar bot={bot}/><h2>{bot.name} に依頼する</h2>
          <p>{bot.instructions || '新しいスレッドです。最初の依頼を入力してください。'}</p>
        </div>}
        {thread.messages.map(message => <article className={message.role} key={message.id}>
          <strong>{message.role === 'user' ? 'あなた' : bot.name}</strong>
          <time>{time(message.createdAt)}</time>
          <div>{message.content}</div>
        </article>)}
        {pending.map(([id, output]) => <article key={id} className="stream">
          <strong>{bot.name} · 生成中</strong><div>{output.text}</div>
        </article>)}
      </div>
      {error && <p role="alert">停止できませんでした。実行状態を確認してください。</p>}
      <form className="compose" onSubmit={e => { e.preventDefault(); if (draft.trim()) setReview(true); }}>
        <textarea aria-label="メッセージ" placeholder={bot.name + ' にメッセージを送る…'}
          maxLength={65536} value={draft} rows={3} onChange={e => setDraft(e.target.value)}
          onKeyDown={e => {
            if (!e.nativeEvent.isComposing && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              e.currentTarget.form?.requestSubmit();
            }
          }}/>
        <div className="row"><small>{bot.provider} / {bot.model}</small>
          <button className="primary" disabled={!draft.trim()}>依頼を確認 <Icon name="arrow"/></button>
        </div>
      </form>
      {review && <Approval title={bot.name + ' への依頼'} detail={draft} close={() => setReview(false)}
        accept={async key => {
          await api.startRun({ threadId: thread.thread.id, prompt: draft }, key);
          follow.current = true;
          setDraft('');
        }}/>}
    </section>
    <Tree thread={thread} bots={bots} cancel={id => {
      setError(false);
      void api.cancelRun({ runId: id }, crypto.randomUUID()).catch(() => setError(true));
    }}/>
  </div>;
}
