import type { Bot, ProviderId, Run, Thread } from '@turnstone/shared';
import { useEffect, useRef, useState } from 'react';
import type { Connection, WorkspaceBridge } from './bridge.js';
import { Brain } from './Brain.js';
import { Chat } from './Chat.js';
import { Routines } from './Routines.js';
import { Settings } from './Settings.js';
import { Welcome } from './Welcome.js';
import { createDemoTeam } from './demoTeam.js';
import { Avatar, Icon, Modal, time } from './elements.js';
import { useThread } from './thread.js';
import './workspace.css';

declare global {
  interface Window {
    turnstone?: WorkspaceBridge;
  }
}

const pages = {
  chat: 'チャット', brain: 'Brain', routines: '定期実行', settings: '接続設定',
};
type Page = keyof typeof pages;
const models = { mock: 'mock', openai: 'gpt-4.1-mini', chatgpt: 'gpt-5' };
const demoSetup = 'turnstone.pendingDemoTeam.v1';

// Remember only an interrupted setup, never prompts or the selected recipients.
// The Core receipts, not renderer storage, make a retry idempotent.
function pendingDemo(value?: boolean) {
  try {
    if (value === true) localStorage.setItem(demoSetup, '1');
    if (value === false) localStorage.removeItem(demoSetup);
    return localStorage.getItem(demoSetup) === '1';
  } catch { return false; }
}

function NewBot({ api, close, created }: {
  api: WorkspaceBridge; close(): void; created(bot: Bot): void;
}) {
  const [provider, setProvider] = useState<ProviderId>('mock');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  return <Modal title="Bot を作成" close={() => { if (!busy) close(); }}>
    <form onSubmit={async e => {
      e.preventDefault();
      const data = new FormData(e.currentTarget);
      setBusy(true);
      try {
        const bot = await api.createBot({
          name: String(data.get('name')), instructions: String(data.get('instructions')),
          model: String(data.get('model')), provider,
        }, crypto.randomUUID());
        created(bot);
        close();
      } catch { setFailed(true); setBusy(false); }
    }}>
      <fieldset disabled={busy}>
        <label>名前<input name="name" required maxLength={100} placeholder="例：リサーチ担当"/></label>
        <label>役割と指示<textarea name="instructions" rows={4} maxLength={32768}/></label>
        <label>プロバイダー<select value={provider} onChange={e => setProvider(e.target.value as ProviderId)}>
          <option value="mock">Mock · ローカルデモ</option>
          <option value="openai">OpenAI API</option>
          <option value="chatgpt">ChatGPT Subscription</option>
        </select></label>
        <label>モデル<input name="model" key={provider} required maxLength={128} defaultValue={models[provider]}/></label>
        {failed && <p role="alert">作成できませんでした。入力と接続を確認してください。</p>}
        <div className="actions"><button className="primary">作成する</button></div>
      </fieldset>
    </form>
  </Modal>;
}

export function App({ api = typeof window === 'undefined' ? undefined : window.turnstone }: {
  api?: WorkspaceBridge | undefined;
}) {
  const [bots, setBots] = useState<Bot[]>([]);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [botId, selectBot] = useState('');
  const [selectedThreads, setSelectedThreads] = useState(new Map<string, string>());
  const [drafts, setDrafts] = useState(new Map<string, string>());
  const [recipients, setRecipients] = useState(new Map<string, string[]>());
  const [demoFailed, setDemoFailed] = useState(() => pendingDemo());
  const [page, setPage] = useState<Page>('chat');
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [catalog, setCatalog] = useState<Connection | 'offline'>('connecting');
  const online = catalog === 'live';
  const [version, setVersion] = useState('');
  const [refresh, reload] = useState(0);
  const [expanded, expand] = useState(false);
  const [showTree, setShowTree] = useState(true);
  const focusDemoWhenReady = useRef(false);
  const menu = useRef<HTMLButtonElement>(null);
  const sidebar = useRef<HTMLElement>(null);
  const bot = bots.find(item => item.id === botId) ?? bots[0];
  const owned = threads.filter(t => t.botId === bot?.id);
  const selected = owned.find(t => t.id === selectedThreads.get(t.botId)) ?? owned[0];
  const { thread, connection } = useThread(api, selected?.id, refresh);

  useEffect(() => {
    const narrow = window.matchMedia('(max-width: 720px)');
    const fit = () => setShowTree(!narrow.matches);
    fit();
    narrow.addEventListener('change', fit);
    return () => narrow.removeEventListener('change', fit);
  }, []);

  useEffect(() => {
    if (!expanded) return;
    const trigger = menu.current;
    const wide = window.matchMedia('(min-width: 921px)');
    const close = () => expand(false);
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !document.querySelector('dialog[open]')) close();
    };
    sidebar.current?.querySelector<HTMLButtonElement>('button[aria-current]')?.focus();
    wide.addEventListener('change', close);
    window.addEventListener('keydown', escape);
    return () => {
      wide.removeEventListener('change', close);
      window.removeEventListener('keydown', escape);
      trigger?.focus();
    };
  }, [expanded]);

  const selectThread = (botId: string, threadId: string) =>
    setSelectedThreads(current => new Map(current).set(botId, threadId));
  const setDraft = (threadId: string, text: string) => setDrafts(current => {
    const next = new Map(current);
    if (text) next.set(threadId, text);
    else next.delete(threadId);
    return next;
  });

  useEffect(() => {
    if (!api) return;
    let stopped = false;
    let loaded = false;
    let timer: number;
    const connect = async () => {
      try {
        const info = await api.getInfo();
        if (stopped) return;
        setVersion(info.version);
        if (info.core === 'stopped' || info.core === 'starting') {
          loaded = false;
          setCatalog(info.core === 'stopped' ? 'offline' : 'connecting');
          if (info.core === 'starting') timer = window.setTimeout(connect, 750);
          return;
        }
        if (loaded) {
          timer = window.setTimeout(connect, 5000);
          return;
        }
        const [bots, threads] = await Promise.all([api.listBots({}), api.listThreads({})]);
        if (stopped) return;
        const newestFirst = threads.toSorted((a, b) => b.createdAt - a.createdAt);
        setBots(bots);
        setThreads(newestFirst);
        // Remember even the initial default. A newly discovered thread must not
        // take focus away from the draft the user was editing before reconnect.
        setSelectedThreads(current => {
          const next = new Map<string, string>();
          for (const { botId, id } of newestFirst) {
            if (!next.has(botId) || current.get(botId) === id) next.set(botId, id);
          }
          return next;
        });
        setCatalog('live');
        loaded = true;
        timer = window.setTimeout(connect, 5000);
      } catch {
        if (stopped) return;
        // A failed probe invalidates the fast path as well as the status badge.
        loaded = false;
        setCatalog('reconnecting');
        timer = window.setTimeout(connect, 3000);
      }
    };
    void connect();
    return () => { stopped = true; clearTimeout(timer); };
  }, [api, refresh]);

  const canLeave = () => !document.querySelector('[data-dirty=true]') ||
    window.confirm('未保存の変更や競合した下書きを破棄しますか？');
  const navigate = (next: Page) => {
    if (page !== next && !canLeave()) return;
    if (next !== page) focusDemoWhenReady.current = false;
    setPage(next);
    expand(false);
  };
  const choose = (id: string) => {
    if (!canLeave()) return;
    focusDemoWhenReady.current = false;
    selectBot(id);
    setPage('chat');
    expand(false);
  };
  const createThread = async (source?: Run) => {
    if (!bot || !api || busy || !canLeave()) return;
    setBusy(true);
    setError(false);
    try {
      const result = await api.createThread({ botId: source?.botId ?? bot.id }, crypto.randomUUID());
      setThreads(all => [result, ...all]);
      selectThread(result.botId, result.id);
      if (source) {
        setDraft(result.id, source.prompt);
        selectBot(current => current === botId ? result.botId : current);
      }
    } catch { setError(true); }
    finally { setBusy(false); }
  };
  const addThread = () => createThread();
  const addDemo = async () => {
    if (!api || busy || !online || !canLeave()) return;
    setBusy(true);
    setDemoFailed(false);
    pendingDemo(true);
    // Leave a dirty editor only at the point the user agreed to leave it.
    // A subsequent navigation takes priority over opening the completed demo.
    setPage('chat');
    focusDemoWhenReady.current = true;
    try {
      const { thread } = await createDemoTeam(api);
      // The Core chooses reviewers in catalog order. A retry can discover
      // bots that predate some of those already visible in this window.
      setBots(await api.listBots({}));
      setThreads(all => [thread, ...all.filter(t => t.id !== thread.id)]);
      if (focusDemoWhenReady.current) {
        selectThread(thread.botId, thread.id);
        selectBot(thread.botId);
      }
      pendingDemo(false);
    } catch { setDemoFailed(true); }
    finally { focusDemoWhenReady.current = false; setBusy(false); }
  };
  const status = !api ? 'offline' : online && selected ? connection : catalog;
  const statusText = { offline: '未接続', live: '接続済み', connecting: '接続中', reconnecting: '再接続中' };
  const retry = () => {
    if (api) void api.retryCore().catch(() => {}).finally(() => reload(n => n + 1));
  };

  return <main className={expanded ? 'expanded' : ''}>
    {expanded && <button className="shade" aria-label="メニューを閉じる" onClick={() => expand(false)}/>}
    <nav ref={sidebar} id="sidebar" aria-label="ワークスペース">
      <div className="brand"><Icon name="stone"/><h1>Turnstone</h1></div>
      {(Object.keys(pages) as Page[]).map(key => <button key={key}
        aria-current={page === key ? 'page' : undefined} onClick={() => navigate(key)}>
        <Icon name={key}/>{pages[key]}
      </button>)}
      <div className="row bots"><small>マイ Bot <span>{bots.length}</span></small>
        <button aria-label="Bot を追加" title="Bot を追加" disabled={!online || busy}
          onClick={() => { expand(false); setAdding(true); }}><Icon name="plus"/></button>
      </div>
      <div className="botlist">
        {bots.map(item => <button key={item.id} aria-label={item.name} title={item.name}
          aria-pressed={item.id === bot?.id} onClick={() => choose(item.id)}>
          <Avatar bot={item}/><span className="line">{item.name}</span>
          {item.id === bot?.id && <Icon name="chevron"/>}
        </button>)}
      </div>
      <footer><span className={'dot ' + status}/><span role="status">{statusText[status]}</span>
        {version && <small>v{version}</small>}
      </footer>
    </nav>
    <section className="workspace" inert={expanded}>
      <header>
        <button ref={menu} className="menu bare" aria-label="メニュー" aria-expanded={expanded}
          aria-controls="sidebar" onClick={() => expand(true)}><Icon name="menu"/></button>
        <strong>{pages[page]}</strong>
        {bot && page !== 'settings' && <><Icon name="chevron"/><b className="line" title={bot.name}>{bot.name}</b></>}
        {bot && (page === 'chat' || page === 'routines') && <div className="actions">
          {!!owned.length && <select aria-label="スレッド" value={selected?.id}
            onChange={e => {
              if (!canLeave()) return;
              focusDemoWhenReady.current = false;
              selectThread(bot.id, e.target.value);
            }}>
            {owned.map((t, index) => <option key={t.id} value={t.id}>#{owned.length - index} · {time(t.createdAt)}</option>)}
          </select>}
          <button onClick={addThread} disabled={busy || !online}><Icon name="plus"/>新規スレッド</button>
          {thread && page === 'chat' && <button className="bare panel-toggle"
            aria-label="実行ツリーの表示" aria-expanded={showTree} aria-controls="run-tree"
            title={showTree ? '実行ツリーを閉じる' : '実行ツリーを開く'} onClick={() => setShowTree(value => !value)}>
            <Icon name="panel"/><span>{showTree ? '会話に戻る' : '進捗'}</span>
            {!showTree && thread.runs.some(run => ['running', 'queued', 'waiting_for_child'].includes(run.status)) &&
              <i aria-label="進行中"/>}
          </button>}
        </div>}
      </header>
      {error && <p role="alert">スレッドを作成できませんでした。</p>}
      {demoFailed && <div className="banner" role="alert">チームの準備が中断されました。
        <button disabled={busy || !online} onClick={addDemo}>準備を再開</button>
        <button className="bare" aria-label="準備の案内を閉じる" onClick={() => {
          pendingDemo(false);
          setDemoFailed(false);
        }}><Icon name="close"/></button>
      </div>}
      {(status === 'offline' || status === 'reconnecting') &&
        <div className="banner" role="status">
          {!api ? 'ローカル機能は Electron アプリから利用できます。' :
            status === 'reconnecting' ? 'Core に再接続しています。' : 'Core を起動できません。接続設定は利用できます。'}
          {api && <button onClick={retry}>再接続</button>}
        </div>}
      {api && page === 'settings' ? <Settings api={api}/>
        : api && page === 'brain' ? <Brain bot={bot} api={api}/>
        : api && thread && bot ? page === 'routines'
          ? <Routines thread={thread} api={api} bots={bots} openChat={() => navigate('chat')} key={thread.thread.id}/>
          : <Chat thread={thread} api={api} bot={bot} bots={bots} key={thread.thread.id}
              showTree={showTree}
              createChildDraft={busy || !online ? undefined : createThread}
              selected={recipients.get(thread.thread.id) ?? []}
              setSelected={ids => setRecipients(current => {
                const next = new Map(current);
                if (ids.length) next.set(thread.thread.id, ids);
                else next.delete(thread.thread.id);
                return next;
              })}
              draft={drafts.get(thread.thread.id) ?? ''} setDraft={text => setDraft(thread.thread.id, text)}/>
        : online && !bot ? <Welcome onCreate={() => setAdding(true)} onDemo={addDemo} busy={busy}/>
        : <div className="empty">
          {bot ? <Avatar bot={bot}/> : <Icon name="stone"/>}
          <h2>{!online ? 'ローカルワークスペース' : selected ? '会話を読み込んでいます…' : bot?.name}</h2>
          {online && bot && !selected && <>
            <p>{bot.instructions || 'スレッドを作成して依頼を始めましょう。'}</p>
            <button disabled={busy} className="primary" onClick={addThread}>
              <Icon name="plus"/>スレッドを作成
            </button>
          </>}
        </div>}
    </section>
    {adding && api && <NewBot api={api} close={() => setAdding(false)} created={item => {
      setBots(all => [...all, item]);
      choose(item.id);
    }}/>}
  </main>;
}
