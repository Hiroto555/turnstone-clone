import type { Bot, Run } from '@turnstone/shared';
import { useEffect, useRef, useState } from 'react';
import type { WorkspaceBridge } from './bridge.js';
import type { Conversation } from './thread.js';
import { Approval, Avatar, Badge, Icon, originLabel, time } from './elements.js';
import { demoBots, demoPrompt } from './parallelDemo.js';

export function Tree({ thread, bots, cancel, revise, createChildDraft }: {
  thread: Conversation; bots: Bot[]; cancel: (id: string) => void; revise?: (prompt: string) => void;
  createChildDraft?: ((run: Run) => void) | undefined;
}) {
  const steps = new Map(thread.delegations.map(step => [step.childRunId, step]));
  const origins = new Map(thread.messages.filter(m => m.role === 'user').map(m => [m.runId, m.origin]));
  const roots: Run[] = [];
  const children = new Map<string, Map<number, Run[]>>();
  for (const run of thread.runs) {
    if (!run.parentRunId) {
      roots.push(run);
      continue;
    }
    const generations = children.get(run.parentRunId) ?? new Map<number, Run[]>();
    const generation = steps.get(run.id)?.generation ?? 0;
    const group = generations.get(generation) ?? [];
    group.push(run);
    generations.set(generation, group);
    children.set(run.parentRunId, generations);
  }
  const render = (run: Run) => {
    const step = steps.get(run.id);
    const generations = children.get(run.id);
    return <li key={run.id}>
      <div className="row"><strong>{bots.find(bot => bot.id === run.botId)?.name ?? run.botId}</strong>
        {['queued', 'running', 'waiting_for_child'].includes(run.status) &&
          <button className="small" onClick={() => cancel(run.id)}>停止</button>}
      </div>
      {origins.get(run.id) === 'routine'
        ? <details><summary>定期巡回</summary><p>{run.prompt}</p></details>
        : <p className="line" title={run.prompt}>{step?.stepKey ?? run.prompt}</p>}
      <small className="run-id" title={run.id}>実行 {run.id.slice(0, 8)}</small>
      {run.status === 'failed' && run.errorCode === 'poison_pill_quarantined' ? <>
        <span title="quarantined" className="badge failed">隔離済み</span>
        <p>この実行中に Core が繰り返し異常終了したため、自動再試行を停止しました。
          他の実行は続行できます。再試行する場合は、内容を見直して新しい依頼として送信してください。</p>
        {run.parentRunId && <p>この子 Bot の新規スレッドに下書きを作成します。</p>}
        {revise && <button className="small revise" disabled={!!run.parentRunId && !createChildDraft}
          onClick={() => run.parentRunId ? createChildDraft?.(run) : revise(run.prompt)}>見直して再送信</button>}
      </> : <>
        <Badge status={run.status}/>
        {run.errorCode && <small>{run.errorCode === 'auth_required' ?
          '接続設定から再認証してください' : run.errorCode}</small>}
      </>}
      {generations && [...generations].sort(([a], [b]) => a - b).map(([generation, group]) => {
        const label = generation ? '第 ' + generation + ' 世代' : '委任先';
        const completed = group.filter(child => child.status === 'succeeded').length;
        return <div className="generation" key={generation}>
          <div className="row"><strong>{label}</strong><small>{completed} / {group.length} 完了</small></div>
          <ol aria-label={label}>{group.sort((a, b) =>
            (steps.get(a.id)?.ordinal ?? 0) - (steps.get(b.id)?.ordinal ?? 0)).map(render)}</ol>
        </div>;
      })}
    </li>;
  };
  return <aside className="tree">
    <h3><Icon name="tree"/>実行ツリー</h3>
    {roots.length ? <ol>{roots.reverse().map(render)}</ol>
      : <p>実行すると、親 Bot と委任先の進捗がここに表示されます。</p>}
  </aside>;
}

export function Chat({ api, thread, bot, bots, draft, setDraft, createChildDraft }: {
  api: WorkspaceBridge; thread: Conversation; bot: Bot; bots: Bot[];
  draft: string; setDraft(text: string): void;
  createChildDraft?: ((run: Run) => void) | undefined;
}) {
  const [review, setReview] = useState<'draft' | 'demo'>();
  const delegates = demoBots(bot.id, bots);
  const [error, setError] = useState(false);
  const composer = useRef<HTMLTextAreaElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useEffect(() => {
    if (follow.current && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [thread.messages, thread.drafts]);
  const pending = [...thread.drafts].filter(([id]) => thread.runs.find(r => r.id === id)?.parentRunId === null);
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
        {thread.messages.map(message => {
          const { role, origin, content, createdAt } = message;
          const automatic = role === 'user' && origin === 'routine';
          const style = role === 'user' && origin !== 'manual' ? 'notice' : role;
          return <article className={style} key={message.id}>
            <strong>{role === 'assistant' ? bot.name : origin === 'manual' ? 'あなた' : originLabel(origin)}</strong>
            <time>{time(createdAt)}</time>
            {automatic ? <details><summary>自動生成された指示を表示</summary><div>{content}</div></details>
              : <div>{content}</div>}
          </article>;
        })}
        {pending.map(([id, output]) => <article key={id} className="stream">
          <strong>{bot.name} · 生成中</strong><div>{output.text}</div>
        </article>)}
      </div>
      {error && <p role="alert">停止できませんでした。実行状態を確認してください。</p>}
      {bot.provider === 'mock' && <div className="demo">
        <button className="small" disabled={delegates.length < 2} onClick={() => setReview('demo')}>
          <Icon name="tree"/>並列委任デモ
        </button>
        <small className="line">{delegates.length < 2
          ? '他に Mock Bot が 2 体必要です' : delegates.map(bot => bot.name).join(' ＋ ')}</small>
      </div>}
      <form className="compose" onSubmit={e => { e.preventDefault(); if (draft.trim()) setReview('draft'); }}>
        <textarea ref={composer} aria-label="メッセージ" placeholder={bot.name + ' にメッセージを送る…'}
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
      {review && <Approval title={bot.name + ' への依頼'} close={() => setReview(undefined)}
        detail={review === 'demo' ? demoPrompt + '\n\nローカルのみ · ' +
          delegates.map(bot => bot.name).join(' と ') + ' に委任します。' : draft}
        accept={async key => {
          await api.startRun({ threadId: thread.thread.id, prompt: review === 'demo' ? demoPrompt : draft }, key);
          follow.current = true;
          if (review === 'draft') setDraft('');
        }}/>}
    </section>
    <Tree thread={thread} bots={bots} createChildDraft={createChildDraft} revise={prompt => {
      if (draft && draft !== prompt && !window.confirm('編集中の下書きを隔離された依頼で置き換えますか？')) return;
      setDraft(prompt);
      composer.current?.focus();
    }} cancel={id => {
      setError(false);
      void api.cancelRun({ runId: id }, crypto.randomUUID()).catch(() => setError(true));
    }}/>
  </div>;
}
