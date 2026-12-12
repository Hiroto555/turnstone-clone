import type { AuthStatus } from '@turnstone/shared';
import { useEffect, useRef, useState } from 'react';
import type { WorkspaceBridge } from './bridge.js';

const names = { openai: 'OpenAI API', chatgpt: 'ChatGPT Subscription', github: 'GitHub' };
const labels = {
  ready: '接続済み', reauth_required: '認証期限切れ', signed_out: '未接続', unavailable: '利用不可',
};

export function ProviderCard({ auth, busy, failed, action }: {
  auth: AuthStatus; busy: boolean; failed: boolean;
  action: (name: 'signIn' | 'signOut' | 'status') => void;
}) {
  const { provider, status } = auth;
  const oauth = provider === 'chatgpt';
  return <article className="card">
    <div className="row"><h3>{names[provider]}</h3>
      <span className={'badge ' + status}>{!oauth && status === 'ready' ? 'キー保存済み' : labels[status]}</span>
    </div>
    {status === 'unavailable' ? <p>{oauth ? 'Codex CLI と OS キーリングを確認してください。' :
      'OS の鍵保管庫を利用できません。ロックを解除して再確認してください。平文では保存しません。'}</p>
      : <p>{oauth ? 'システムブラウザでログインします。認証情報は Codex が管理します。'
        : (provider === 'openai' ? 'API キー' : 'Pull requests 読み取り専用のトークン') +
          'をコピー後、OS の確認画面で取り込んでください。保存後にクリップボードから消去します。'}</p>}
    {status === 'reauth_required' && <p role="alert">認証が失効しました。再接続してください。</p>}
    {failed && <p role="alert">操作を完了できませんでした。接続設定を確認してください。</p>}
    <div className="actions">
      {busy ? <><span role="status">{oauth ? 'ブラウザでの認証を待っています…' : '処理中…'}</span>
        {oauth && <button onClick={() => action('signOut')}>キャンセル</button>}</>
        : <>
          {status === 'ready' && <button onClick={() => action('signOut')}>接続を解除</button>}
          {!oauth && status === 'ready' && <button onClick={() => action('signIn')}>キーを更新</button>}
          {status !== 'ready' && <button className="primary" onClick={() =>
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
  const [operation, setOperation] = useState<'signIn' | 'signOut' | 'status'>();
  const sequence = useRef(0);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (operation) return;
    const current = sequence.current;
    let active = true;
    const refresh = () => void api.status(provider).then(result => {
      if (active && current === sequence.current) setAuth(result);
    }).catch(() => {
      if (active && current === sequence.current) setAuth({ provider, status: 'unavailable' });
    });
    refresh();
    const timer = window.setInterval(refresh, 60_000);
    return () => { active = false; clearInterval(timer); };
  }, [api, provider, operation]);
  if (!auth) return <p>{names[provider]} を確認中…</p>;
  if (operation === 'signOut' || operation === 'status') return <p role="status">{names[provider]} を確認中…</p>;
  return <ProviderCard auth={auth} busy={!!operation} failed={failed} action={async name => {
    const current = ++sequence.current;
    setOperation(name);
    setFailed(false);
    try {
      const result = await api[name](provider);
      if (current === sequence.current) setAuth(result);
    } catch {
      if (current === sequence.current) setFailed(true);
    } finally { if (current === sequence.current) setOperation(undefined); }
  }}/>;
}

export function Settings({ api }: { api: WorkspaceBridge }) {
  return <section className="scroll"><div className="page">
    <h2>サービス接続</h2><p>Bot ごとに使用するプロバイダーを選べます。自動で切り替わることはありません。</p>
    {(['openai', 'chatgpt', 'github'] as const).map(provider =>
      <Provider key={provider} api={api} provider={provider}/>)}
  </div></section>;
}
