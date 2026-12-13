import { useId } from 'react';
import './welcome.css';

export function Welcome({ onCreate, onDemo, busy }: {
  onCreate: () => void; onDemo: () => void; busy: boolean;
}) {
  const note = useId();
  return <div className="welcome">
    <div className="welcome-panel">
      <div className="welcome-copy">
        <p className="welcome-eyebrow">はじめに</p>
        <h2 className="welcome-title">最初の Bot を作成しましょう</h2>
        <p className="welcome-lead">
          担当ごとに Bot を作って、ひとつの依頼を分担できます。進捗と回答は同じ会話で確認できます。
        </p>
        <div className="welcome-actions">
          <button type="button" className="welcome-button welcome-primary"
            disabled={busy} onClick={onCreate}>Bot を作成</button>
          <button type="button" className="welcome-button welcome-secondary"
            disabled={busy} onClick={onDemo} aria-describedby={note}>デモチームを作成</button>
        </div>
        <p className="welcome-note" id={note}>
          デモでは外部に送信せず、3 体の Bot で分担を試せます。
        </p>
      </div>
      <div className="welcome-stage">
        <svg className="welcome-figure" viewBox="0 0 276 132" role="img"
          aria-label="親 Bot が 2 体の Bot に作業を委任し、完了を確認する図">
          <path className="welcome-link" d="M78 66h12l36-36h5M90 66l36 36h5M172 30h5l36 36h14M172 102h5l36-36"/>
          <circle className="welcome-joint" cx="90" cy="66" r="2.5"/>
          <circle className="welcome-joint" cx="213" cy="66" r="2.5"/>
          <path className="welcome-facet-1" d="M47 68 31 46l23-7z"/>
          <path className="welcome-facet-2" d="M47 68 17 75l14-29z"/>
          <path className="welcome-facet-3" d="M47 68l7-29 18 27z"/>
          <path className="welcome-facet-4" d="M47 68l9 24H27L17 75z"/>
          <path className="welcome-facet-5" d="M47 68l25-2-16 26z"/>
          <path className="welcome-crease" d="M47 68 17 75M47 68 31 46M47 68l7-29M47 68l25-2M47 68l9 24"/>
          <path className="welcome-mate" d="M134 35.5 142 18l14-4 11 16-10 15.5h-17z"/>
          <path className="welcome-mate-crease" d="M152 31l-18 4.5M152 31 142 18M152 31l4-17M152 31l15-1M152 31l5 14.5"/>
          <path className="welcome-mate" d="M134 96.5l8 17.5 14 4 11-16-10-15.5h-17z"/>
          <path className="welcome-mate-crease" d="M152 101l-18-4.5M152 101l-10 13M152 101l4 17M152 101l15 1M152 101l5-14.5"/>
          <circle className="welcome-done" cx="245" cy="66" r="13"/>
          <path className="welcome-tick" d="M239 66.5l4.2 4.2 7.8-8.6"/>
        </svg>
      </div>
    </div>
  </div>;
}
