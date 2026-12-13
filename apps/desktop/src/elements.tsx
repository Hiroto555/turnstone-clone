import type { Bot, Message, RunStatus } from '@turnstone/shared';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { redact } from './privacy.js';

export function originLabel(origin: Message['origin']) {
  if (origin === 'routine') return '定期巡回';
  if (origin === 'manual') return '手動';
  return '送信元不明';
}

const paths = {
  chat: 'M8 18.5H6.5A3.5 3.5 0 0 1 3 15V7a3.5 3.5 0 0 1 3.5-3.5h11A3.5 3.5 0 0 1 21 7v8a3.5 3.5 0 0 1-3.5 3.5H13L8 22z M7.5 9h9 M7.5 13h5',
  brain: 'M12 6Q7.5 3 3 4.8v14q4.5-1.8 9 1.2 4.5-3 9-1.2v-14Q16.5 3 12 6v14',
  routines: 'M21 12a9 9 0 1 1-9-9 9 9 0 0 1 9 9 M12 7v5l4 2',
  settings: 'M3 7h4m5 0h9M3 17h9m5 0h4 M12 7a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0 M17 17a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0',
  chevron: 'M9 6l6 6-6 6',
  panel: 'M6 4h12a3 3 0 0 1 3 3v10a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3z M15 4v16',
  file: 'M5 4a2 2 0 0 1 2-2h7l5 5v13a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2z M13 2v6h6 M9 12h6 M9 16h4',
  refresh: 'M20 10a8.2 8.2 0 1 0-.6 6 M15 10h5V5',
  local: 'M3 5a1 1 0 0 1 1-1h16a1 1 0 0 1 1 1v11H3zM2 20h20',
  plus: 'M12 5v14 M5 12h14',
  arrow: 'M12 20V4 M5 11l7-7 7 7',
  tree: 'M4 3h6v6H4z M7 9v8h7 M14 14h6v6h-6z',
  close: 'M5 5l14 14M5 19 19 5',
  check: 'm4 12 5 5 11-11',
  menu: 'M3 6h18M3 12h18M3 18h18',
};
export function Icon({ name }: { name: keyof typeof paths | 'stone' }) {
  if (name === 'stone') return <svg className="stone" aria-hidden="true" width="28" height="28" viewBox="0 0 32 32">
    <path fill="#9285ef" d="M2 12 12 2h15L17 12z"/>
    <path fill="#393198" d="m2 12 15 0-6 18z"/>
    <path fill="#6356d6" d="M20 13 30 3l-5 17-11 10z"/>
  </svg>;
  return <svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24"
    fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
    <path d={paths[name]}/>
  </svg>;
}

export function Avatar({ bot }: { bot: Bot }) {
  const index = Array.from(bot.name).reduce((n, char) => (27 * n + char.codePointAt(0)!) % 997, 0) % 6;
  return <span aria-hidden="true" className={'avatar c' + index}>
    <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor"
      strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
      <rect x="3.5" y="6.5" width="17" height="13.5" rx={[6, 4, 5][index % 3]}/>
      {index % 3 === 0 ? <path d="M12 6V3m-1.5 0h3M2 12v2m20-2v2"/> :
        index % 3 === 1 ? <path d="M8 6 6 3m10 3 2-3"/> : <path d="M12 6V4l3-1M2 12v2m20-2v2"/>}
      <path strokeWidth="2.2" d="M9 12.5v1.8m6-1.8v1.8"/>
    </svg>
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
