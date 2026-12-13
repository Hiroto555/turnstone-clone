import type { Bot, ProviderId, Run, Thread } from '@turnstone/shared';
import { useEffect, useState } from 'react';
import type { Connection, WorkspaceBridge } from './bridge.js';
import { Brain } from './Brain.js';
import { Chat } from './Chat.js';
import { Routines } from './Routines.js';
import { Settings } from './Settings.js';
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
  const [page, setPage] = useState<Page>('chat');
  const [adding, setAdding] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [catalog, setCatalog] = useState<Connection | 'offline'>('connecting');
  const online = catalog === 'live';
  const [version, setVersion] = useState('');
  const [refresh, reload] = useState(0);
  const [expanded, expand] = useState(false);
  const bot = bots.find(item => item.id === botId) ?? bots[0];
  const owned = threads.filter(t => t.botId === bot?.id);
  const selected = owned.find(t => t.id === selectedThreads.get(t.botId)) ?? owned[0];
  const { thread, connection } = useThread(api, selected?.id, refresh);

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
    setPage(next);
    expand(false);
  };
  const choose = (id: string) => {
    if (!canLeave()) return;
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
  const status = !api ? 'offline' : online && selected ? connection : catalog;
  const statusText = { offline: '未接続', live: '接続済み', connecting: '接続中', reconnecting: '再接続中' };
  const retry = () => {
    if (api) void api.retryCore().catch(() => {}).finally(() => reload(n => n + 1));
  };

  return <main className={expanded ? 'expanded' : ''}>
    {expanded && <button className="shade" aria-label="メニューを閉じる" onClick={() => expand(false)}/>}
    <nav aria-label="ワークスペース">
      <div className="brand"><Icon name="stone"/><h1>Turnstone</h1></div>
      <small>ローカルワークスペース</small>
      {(Object.keys(pages) as Page[]).map(key => <button key={key}
        aria-current={page === key ? 'page' : undefined} onClick={() => navigate(key)}>
        <Icon name={key}/>{pages[key]}
      </button>)}
      <div className="row bots"><small>BOTS · {bots.length}</small>
        <button aria-label="Bot を追加" disabled={!online} onClick={() => setAdding(true)}><Icon name="plus"/></button>
      </div>
      <div className="botlist">
        {bots.map(item => <button key={item.id} aria-pressed={item.id === bot?.id} onClick={() => choose(item.id)}>
          <Avatar bot={item}/><span className="line">{item.name}</span>
        </button>)}
      </div>
      <footer><span className={'dot ' + status}/><span role="status">{statusText[status]}</span>
        {version && <small>v{version}</small>}
      </footer>
    </nav>
    <section className="workspace">
      <header>
        <button className="menu bare" aria-label="メニュー" onClick={() => expand(!expanded)}><Icon name="menu"/></button>
        <strong>{pages[page]}</strong>
        {bot && page !== 'settings' && <><span>/</span><b className="line">{bot.name}</b></>}
        {bot && (page === 'chat' || page === 'routines') && <div className="actions">
          {!!owned.length && <select aria-label="スレッド" value={selected?.id}
            onChange={e => { if (canLeave()) selectThread(bot.id, e.target.value); }}>
            {owned.map(t => <option key={t.id} value={t.id}>{time(t.createdAt)} · {t.id.slice(0, 6)}</option>)}
          </select>}
          <button onClick={addThread} disabled={busy || !online}><Icon name="plus"/>新規スレッド</button>
        </div>}
      </header>
      {error && <p role="alert">スレッドを作成できませんでした。</p>}
      {(status === 'offline' || status === 'reconnecting') &&
        <div className="banner" role="status">
          {!api ? 'ローカル機能は Electron アプリから利用できます。' :
            status === 'reconnecting' ? 'Core に再接続しています。' : 'Core を起動できません。接続設定は利用できます。'}
          {api && <button onClick={retry}>再接続</button>}
        </div>}
      {api && page === 'settings' ? <Settings api={api}/>
        : api && page === 'brain' ? <Brain key={bot?.id} bot={bot} api={api}/>
        : api && thread && bot ? page === 'routines'
          ? <Routines thread={thread} api={api} bots={bots} openChat={() => navigate('chat')} key={thread.thread.id}/>
          : <Chat thread={thread} api={api} bot={bot} bots={bots} key={thread.thread.id}
              createChildDraft={busy || !online ? undefined : createThread}
              draft={drafts.get(thread.thread.id) ?? ''} setDraft={text => setDraft(thread.thread.id, text)}/>
        : <div className="empty">
          <span className="logo"><Icon name="stone"/></span>
          <h2>{!online ? 'ローカル Bot ワークスペース' : selected ? '会話を読み込んでいます…' :
            bot ? bot.name : '最初の Bot を作成しましょう'}</h2>
          {!selected && <p>{bot ? 'スレッドを作成して依頼を始めましょう。' :
            '専門の Bot に仕事を依頼し、共有 Brain に知識を蓄積できます。'}</p>}
          {online && !selected && <button disabled={busy} className="primary"
            onClick={bot ? addThread : () => setAdding(true)}>
            <Icon name="plus"/>{bot ? 'スレッドを作成' : 'Bot を作成'}
          </button>}
        </div>}
    </section>
    {adding && api && <NewBot api={api} close={() => setAdding(false)} created={item => {
      setBots(all => [...all, item]);
      choose(item.id);
    }}/>}
  </main>;
}
