import type { AuthStatus } from '@turnstone/shared';
import { useEffect, useRef, useState } from 'react';
import type { WorkspaceBridge } from './bridge.js';
import './connection-settings.css';

const names = { openai: 'OpenAI API', chatgpt: 'ChatGPT Subscription', github: 'GitHub' };
const methods = {
  openai: 'API キー · OS 鍵保管庫で暗号化',
  chatgpt: 'ブラウザ OAuth · Codex CLI 管理',
  github: 'Pull requests の読み取り · OS 鍵保管庫',
};
const labels = {
  ready: '接続済み', reauth_required: '認証期限切れ', signed_out: '未接続', unavailable: '利用不可',
};
const keyLabels = { ...labels, ready: 'キー保存済み', signed_out: '未接続（キー未登録）' };
const regions: readonly {
  id: string;
  title: string;
  note: string;
  providers: readonly AuthStatus['provider'][];
}[] = [
  {
    id: 'cs-region-inference',
    title: 'AI モデル',
    note: 'Bot の応答生成に使用',
    providers: ['openai', 'chatgpt'],
  },
  {
    id: 'cs-region-integration',
    title: '外部サービス連携',
    note: '定期実行の PR 監視（読み取り専用）',
    providers: ['github'],
  },
];

function ServiceMark({ provider }: { provider: AuthStatus['provider'] }) {
  if (provider === 'openai') {
    return <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 3.25 19.58 7.62v8.76L12 20.75 4.42 16.38V7.62Z"/>
      <circle cx="12" cy="12" r="2.75"/>
      <path d="M12 3.25v6M19.58 16.38l-5.2-3M4.42 16.38l5.2-3"/>
    </svg>;
  }
  if (provider === 'chatgpt') {
    return <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none"
      stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
      <path d="M6.75 4.75h10.5a2.5 2.5 0 0 1 2.5 2.5v6.5a2.5 2.5 0 0 1-2.5 2.5h-6l-3.5 2.75v-2.75h-1a2.5 2.5 0 0 1-2.5-2.5v-6.5a2.5 2.5 0 0 1 2.5-2.5Z"/>
      <path d="M12 7.5c.35 1.85 1.15 2.65 3 3-1.85.35-2.65 1.15-3 3-.35-1.85-1.15-2.65-3-3 1.85-.35 2.65-1.15 3-3Z"/>
    </svg>;
  }
  return <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" fill="none"
    stroke="currentColor" strokeWidth="1.45" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="7" cy="6.25" r="2"/>
    <circle cx="7" cy="17.75" r="2"/>
    <circle cx="17" cy="17.75" r="2"/>
    <path d="M7 8.25v7.5M13 6.25h1.5a2.5 2.5 0 0 1 2.5 2.5v7M14.75 4.25 12.5 6.25l2.25 2"/>
  </svg>;
}

function ConditionMark({ status }: { status: AuthStatus['status'] }) {
  if (status === 'ready') {
    return <svg aria-hidden="true" focusable="false" viewBox="0 0 12 12" fill="none"
      stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="6" cy="6" r="4.5"/>
      <path d="m4.1 6.1 1.3 1.3 2.6-2.7"/>
    </svg>;
  }
  if (status === 'reauth_required') {
    return <svg aria-hidden="true" focusable="false" viewBox="0 0 12 12" fill="none"
      stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="6" cy="6" r="4.5"/>
      <path d="M6 3.7v2.5l1.6 1"/>
    </svg>;
  }
  if (status === 'unavailable') {
    return <svg aria-hidden="true" focusable="false" viewBox="0 0 12 12" fill="none"
      stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3" y="5.5" width="6" height="4.5" rx="1.1"/>
      <path d="M4.3 5.5V4.2a1.7 1.7 0 0 1 3.4 0v1.3"/>
    </svg>;
  }
  return <svg aria-hidden="true" focusable="false" viewBox="0 0 12 12" fill="none"
    stroke="currentColor" strokeWidth="1.3">
    <circle cx="6" cy="6" r="4"/>
  </svg>;
}

export function ProviderCard({ auth, busy, failed, action }: {
  auth: AuthStatus; busy: boolean; failed: boolean;
  action: (name: 'signIn' | 'signOut' | 'status') => void;
}) {
  const { provider, status } = auth;
  const oauth = provider === 'chatgpt';
  return <article className={'card cs-card cs-card--' + status + (busy ? ' cs-card--busy' : '')}>
    <div className="row cs-card-top">
      <div className="cs-identity">
        <span className="cs-mark" aria-hidden="true"><ServiceMark provider={provider}/></span>
        <div className="cs-title-block">
          <h3>{names[provider]}</h3>
          <span className="cs-method">{methods[provider]}</span>
        </div>
      </div>
      <span className={'badge ' + status + ' cs-badge'}>
        <ConditionMark status={status}/>
        <span>{(oauth ? labels : keyLabels)[status]}</span>
      </span>
    </div>
    <div className="cs-body">
      {status === 'unavailable' ? <p className="cs-desc">{oauth ? 'Codex CLI と OS キーリングを確認してください。' :
        'キーの登録状態を確認できません。保存済みのキーは上書きしません。' +
        'OS の鍵保管庫がロック中の場合は解除してから再確認してください。'}</p>
        : <p className="cs-desc">{oauth ? 'システムブラウザでログインします。認証情報は Codex が管理します。'
          : (provider === 'openai' ? 'API キー' : 'Pull requests 読み取り専用のトークン') +
            'をコピー後、OS の確認画面で取り込んでください。保存後にクリップボードから消去します。'}</p>}
      {status === 'reauth_required' && <p role="alert" className="cs-alert cs-alert--warn">認証が失効しました。再接続してください。</p>}
      {failed && <p role="alert" className="cs-alert cs-alert--error">操作を完了できませんでした。接続設定を確認してください。</p>}
    </div>
    <div className="actions cs-actions">
      {busy ? <><span role="status" className="cs-busy-status">
        <span className="cs-spinner" aria-hidden="true"/>
        {oauth ? 'ブラウザでの認証を待っています…' : '処理中…'}
      </span>
      {oauth && <button type="button" className="cs-btn cs-btn-secondary" onClick={() => action('signOut')}>キャンセル</button>}</>
        : <>
          {status === 'ready' && <button type="button" className="cs-btn cs-btn-disconnect" onClick={() => action('signOut')}>接続を解除</button>}
          {!oauth && status === 'ready' && <button type="button" className="cs-btn cs-btn-secondary" onClick={() => action('signIn')}>キーを更新</button>}
          {status !== 'ready' && <button type="button" className="primary cs-btn cs-btn-primary" onClick={() =>
            action(status === 'unavailable' ? 'status' : 'signIn')}>
            {status === 'unavailable' ? '再確認' : !oauth ? '安全に取り込む'
              : status === 'reauth_required' ? '再ログイン' : 'ChatGPT でログイン'}
          </button>}
        </>}
    </div>
  </article>;
}

function Provider({ api, provider }: { api: WorkspaceBridge; provider: AuthStatus['provider'] }) {
  const [auth, setAuth] = useState<AuthStatus>();
  const [operation, setOperation] = useState<'signIn' | 'signOut'>();
  const [recheck, setRecheck] = useState(0);
  const sequence = useRef(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (operation) return;
    const current = sequence.current;
    let active = true;
    let timer: number;
    const refresh = async () => {
      const result = await api.status(provider).catch(() => ({ provider, status: 'unavailable' } as const));
      if (!active || current !== sequence.current) return;
      setAuth(result);
      timer = window.setTimeout(refresh, 60_000);
    };
    void refresh();
    return () => { active = false; clearTimeout(timer); };
  }, [api, provider, operation, recheck]);
  if (!auth && !recheck) {
    return <p className="cs-checking"><span className="cs-checking-dot" aria-hidden="true"/>{names[provider]} を確認中…</p>;
  }
  if (!auth || operation === 'signOut') {
    return <p role="status" className="cs-checking"><span className="cs-checking-dot" aria-hidden="true"/>{names[provider]} を確認中…</p>;
  }
  return <ProviderCard auth={auth} busy={!!operation} failed={failed} action={async name => {
    const current = ++sequence.current;
    setFailed(false);
    if (name === 'status') {
      setAuth(undefined);
      setRecheck(current);
      return;
    }
    setOperation(name);
    try {
      const result = await api[name](provider);
      if (current === sequence.current) setAuth(result);
    } catch {
      if (current === sequence.current) setFailed(true);
    } finally { if (current === sequence.current) setOperation(undefined); }
  }}/>;
}

export function Settings({ api }: { api: WorkspaceBridge }) {
  return <section className="scroll cs-settings"><div className="page cs-page">
    <div className="cs-header">
      <h2>サービス接続</h2>
      <p className="cs-lead">Bot ごとに使用するプロバイダーを選べます。自動で切り替わることはありません。</p>
    </div>
    {regions.map(region => <section key={region.id} className="cs-region" aria-labelledby={region.id}>
      <div className="cs-region-head">
        <div id={region.id} className="cs-region-title">{region.title}</div>
        <span className="cs-region-note">{region.note}</span>
      </div>
      <div className="cs-region-list">
        {region.providers.map(provider => <Provider key={provider} api={api} provider={provider}/>)}
      </div>
    </section>)}
  </div></section>;
}
