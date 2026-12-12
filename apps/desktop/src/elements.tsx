import type { Bot, Message, RunStatus } from '@turnstone/shared';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { redact } from './privacy.js';

export function originLabel(origin: Message['origin']) {
  if (origin === 'routine') return '定期巡回';
  if (origin === 'manual') return '手動';
  return '送信元不明';
}

const paths = {
  stone: 'M3 16 8 6l8-3 5 8-5 9H6z M3 16l10-4 3-9 M13 12l3 8 M13 12l8-1 M8 6l5 6',
  chat: 'M4 4h16v13H9l-5 4z M8 9h8 M8 13h5',
  brain: 'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14',
  routines: 'M21 12a9 9 0 1 1-9-9 9 9 0 0 1 9 9 M12 7v5l4 2',
  settings: 'M3 7h5m4 0h9M3 17h9m4 0h5 M8 5h4v4H8z M12 15h4v4h-4z',
  plus: 'M12 5v14 M5 12h14',
  arrow: 'M12 20V4 M5 11l7-7 7 7',
  tree: 'M4 3h6v6H4z M7 9v8h7 M14 14h6v6h-6z',
  close: 'M5 5l14 14M5 19 19 5',
  check: 'm4 12 5 5 11-11',
  menu: 'M3 6h18M3 12h18M3 18h18',
};
export function Icon({ name }: { name: keyof typeof paths }) {
  return <svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24"
    fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    <path d={paths[name]}/>
  </svg>;
}

export function Avatar({ bot }: { bot: Bot }) {
  return <span aria-hidden="true" className={'avatar c' + (bot.id.charCodeAt(0) % 4)}>
    {Array.from(bot.name)[0]}
  </span>;
}

export function Badge({ status }: { status: RunStatus }) {
  const label = status === 'succeeded' ? 'completed' : status === 'cancelled' ? 'canceled' : status;
  return <span className={'badge ' + status}>{label}</span>;
}

export const time = (value: number) => new Date(value).toLocaleString('ja-JP', {
  month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
});

export function Modal({ title, close, children }: {
  title: string; close: () => void; children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = ref.current!;
    element.showModal();
    return () => element.close();
  }, []);
  return <dialog ref={ref} aria-label={title} onCancel={e => { e.preventDefault(); close(); }}>
    <div className="row"><h2>{title}</h2>
      <button type="button" className="bare" aria-label="閉じる" onClick={close}><Icon name="close"/></button>
    </div>
    {children}
  </dialog>;
}

export function Approval({ title, detail, accept, close }: {
  title: string; detail: string; accept: (key: string) => Promise<void>; close: () => void;
}) {
  const key = useRef<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  return <Modal title={title} close={() => { if (!busy) close(); }}>
    <p className="preview">{redact(detail)}</p>
    <p>この操作だけを承認します。GitHub への書き込み権限は付与しません。</p>
    {failed && <p role="alert">結果を確認できません。同じ依頼を再試行できます。</p>}
    <form className="actions" onSubmit={async e => {
      e.preventDefault();
      if (busy) return;
      setBusy(true);
      try {
        await accept(key.current ??= crypto.randomUUID());
        close();
      } catch {
        setBusy(false);
        setFailed(true);
      }
    }}>
      <button disabled={busy} type="button" onClick={close}>キャンセル</button>
      <button disabled={busy} className="primary">{busy ? '実行中…' : '承認して実行'}</button>
    </form>
  </Modal>;
}
