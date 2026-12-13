import type { Bot, Run, RunStatus } from '@turnstone/shared';
import type { Conversation } from './thread.js';
import { Badge } from './elements.js';
import './run-tree.css';

const ACTIVE_STATUSES: ReadonlySet<RunStatus> = new Set(['queued', 'running', 'waiting_for_child']);

const ERROR_MESSAGES: Readonly<Record<string, string>> = {
  auth_required: '接続設定から再認証してください',
  approval_denied: '実行の承認が拒否されました',
  child_failed: '委任先の実行が失敗しました',
  oversized_summary: '合計の文字数が多すぎて結果をまとめられませんでした。委任先を減らすか、短い回答を依頼してください。',
};

function isActive(status: RunStatus): boolean {
  return ACTIVE_STATUSES.has(status);
}

function isQuarantined(run: Run): boolean {
  return run.status === 'failed' && run.errorCode === 'poison_pill_quarantined';
}

function TreeHeaderMark({ active }: { active: boolean }) {
  return (
    <svg
      aria-hidden="true"
      className={active ? 'tree-title-icon tree-title-icon-active' : 'tree-title-icon'}
      width="15"
      height="15"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="4.5" cy="3.75" r="2" />
      <path d="M4.5 5.75v6.5M4.5 8.5h4.25M4.5 12.25h4.25" />
      <circle cx="11.25" cy="8.5" r="1.75" />
      <circle cx="11.25" cy="12.25" r="1.75" />
    </svg>
  );
}

function StatusMark({ status, quarantined }: { status: RunStatus; quarantined: boolean }) {
  const kind = quarantined ? 'quarantined' : status;
  return (
    <svg
      aria-hidden="true"
      className={'tree-mark tree-mark-' + kind}
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {quarantined ? (
        <>
          <path d="M5.2 2.25h5.6l2.95 2.95v5.6l-2.95 2.95H5.2l-2.95-2.95V5.2z" />
          <path d="M8 5.4v3.1" />
          <circle cx="8" cy="10.8" r="0.7" fill="currentColor" stroke="none" />
        </>
      ) : status === 'running' ? (
        <>
          <circle cx="8" cy="8" r="5.5" strokeOpacity="0.24" />
          <path className="tree-mark-spin" d="M8 2.5A5.5 5.5 0 0 1 13.5 8" />
          <circle cx="8" cy="8" r="1.65" fill="currentColor" stroke="none" />
        </>
      ) : status === 'waiting_for_child' ? (
        <>
          <circle cx="8" cy="8" r="5.5" strokeOpacity="0.3" />
          <circle cx="8" cy="8" r="2.2" />
        </>
      ) : status === 'succeeded' ? (
        <>
          <circle cx="8" cy="8" r="5.5" strokeOpacity="0.3" />
          <path d="M5.4 8.2 7.2 10l3.5-3.8" />
        </>
      ) : status === 'failed' ? (
        <>
          <circle cx="8" cy="8" r="5.5" strokeOpacity="0.32" />
          <path d="M8 5.2v3.3" />
          <circle cx="8" cy="10.9" r="0.7" fill="currentColor" stroke="none" />
        </>
      ) : status === 'cancelled' ? (
        <>
          <circle cx="8" cy="8" r="5.5" strokeOpacity="0.32" />
          <path d="M5.75 10.25 10.25 5.75" />
        </>
      ) : (
        <>
          <circle cx="8" cy="8" r="5.5" strokeDasharray="2.2 2.2" />
          <circle cx="8" cy="8" r="1.2" fill="currentColor" stroke="none" />
        </>
      )}
    </svg>
  );
}

function EmptyMark() {
  return (
    <svg
      aria-hidden="true"
      className="tree-empty-mark"
      width="36"
      height="36"
      viewBox="0 0 36 36"
      fill="none"
    >
      <rect x="2" y="2" width="32" height="32" rx="9" fill="#ffffff" stroke="#e6e7ef" strokeWidth="1" />
      <path
        d="M12.5 13v11.5M12.5 18.5h6.5M12.5 24.5h6.5"
        stroke="#d0d2df"
        strokeWidth="1.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="12.5" cy="11" r="2.5" fill="#f2f0fc" stroke="#5549c9" strokeWidth="1.4" />
      <circle cx="21.5" cy="18.5" r="2.2" fill="#fafafb" stroke="#9ea1b3" strokeWidth="1.35" />
      <circle cx="21.5" cy="24.5" r="2.2" fill="#fafafb" stroke="#9ea1b3" strokeWidth="1.35" />
    </svg>
  );
}

function ChevronMark() {
  return (
    <svg
      aria-hidden="true"
      className="tree-chevron"
      width="11"
      height="11"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M4.25 2.75 7.75 6l-3.5 3.25" />
    </svg>
  );
}

function ReviseMark() {
  return (
    <svg
      aria-hidden="true"
      className="tree-revise-icon"
      width="12"
      height="12"
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M2.5 7a4.5 4.5 0 1 1 1.32 3.18" />
      <path d="M2.5 4.2V7h2.8" />
    </svg>
  );
}

export interface TreeProps {
  thread: Conversation;
  bots: Bot[];
  cancel: (id: string) => void;
  revise?: ((prompt: string) => void) | undefined;
  createChildDraft?: ((run: Run) => void) | undefined;
}

export function Tree({ thread, bots, cancel, revise, createChildDraft }: TreeProps) {
  const botNames = new Map(bots.map(bot => [bot.id, bot.name]));
  const steps = new Map(thread.delegations.map(step => [step.childRunId, step]));
  const origins = new Map(
    thread.messages.filter(message => message.role === 'user').map(message => [message.runId, message.origin]),
  );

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

  const orderedRoots = [...roots].reverse();
  const hasActiveRun = thread.runs.some(run => isActive(run.status));

  const renderNode = (run: Run, isRoot: boolean, isCurrent: boolean, seen: ReadonlySet<string>) => {
    if (seen.has(run.id)) return null;
    const nextSeen = new Set(seen);
    nextSeen.add(run.id);

    const step = steps.get(run.id);
    const generations = children.get(run.id);
    const botName = botNames.get(run.botId) ?? run.botId;
    const active = isActive(run.status);
    const quarantined = isQuarantined(run);
    const errorMessage = run.errorCode ? ERROR_MESSAGES[run.errorCode] : undefined;

    const itemClasses = [
      isRoot ? 'tree-root' : 'tree-child',
      isRoot && isCurrent ? 'tree-current' : '',
      active ? 'tree-active' : '',
      quarantined ? 'tree-quarantined' : '',
    ].filter(Boolean).join(' ');

    return (
      <li key={run.id} className={itemClasses} data-status={run.status}>
        <div className="tree-node-head">
          <div className="tree-actor">
            <StatusMark status={run.status} quarantined={quarantined} />
            <strong className="tree-bot" title={botName}>{botName}</strong>
          </div>
          {active && (
            <button type="button" className="small tree-stop" onClick={() => cancel(run.id)}>
              停止
            </button>
          )}
        </div>

        {origins.get(run.id) === 'routine' ? (
          <details className="tree-details">
            <summary className="tree-details-summary">
              <ChevronMark />
              <span>定期巡回</span>
            </summary>
            <p className="tree-details-body">{run.prompt}</p>
          </details>
        ) : (
          <p
            className={step?.stepKey ? 'tree-task tree-step' : 'tree-task tree-prompt'}
            title={run.prompt}
          >
            {step && /^manual-\d+$/.test(step.stepKey) ? '手動で委任' : step?.stepKey ?? run.prompt}
          </p>
        )}

        <div className="tree-meta">
          <small className="tree-run-id" title={run.id}>実行 {run.id.slice(0, 8)}</small>
          {quarantined ? (
            <span title="quarantined" className="badge failed">隔離済み</span>
          ) : (
            <Badge status={run.status} />
          )}
        </div>

        {quarantined ? (
          <div className="tree-quarantine">
            <p className="tree-quarantine-text">
              {'この実行中に Core が繰り返し異常終了したため、自動再試行を停止しました。他の実行は続行できます。再試行する場合は、内容を見直して新しい依頼として送信してください。'}
            </p>
            {run.parentRunId && (
              <p className="tree-quarantine-sub">この子 Bot の新規スレッドに下書きを作成します。</p>
            )}
            {revise && (
              <button
                type="button"
                className="small revise tree-revise"
                disabled={!!run.parentRunId && !createChildDraft}
                onClick={() => (run.parentRunId ? createChildDraft?.(run) : revise(run.prompt))}
              >
                <ReviseMark />
                見直して再送信
              </button>
            )}
          </div>
        ) : (
          run.errorCode && (
            <div className="tree-error">
              {errorMessage && <span className="tree-error-msg">{errorMessage}</span>}
              {run.errorCode !== 'auth_required' && (
                <code className="tree-error-code">{run.errorCode}</code>
              )}
            </div>
          )
        )}

        {generations && [...generations].sort(([a], [b]) => a - b).map(([generation, group]) => {
          const label = generation ? '第 ' + generation + ' 世代' : '委任先';
          const sortedGroup = [...group].sort(
            (a, b) => (steps.get(a.id)?.ordinal ?? 0) - (steps.get(b.id)?.ordinal ?? 0),
          );
          const completed = sortedGroup.filter(child => child.status === 'succeeded').length;
          const groupActive = sortedGroup.some(child => isActive(child.status));
          const groupComplete = sortedGroup.length > 0 && completed === sortedGroup.length;
          const percent = sortedGroup.length > 0 ? Math.round((completed / sortedGroup.length) * 100) : 0;

          const generationClasses = [
            'tree-generation',
            groupActive ? 'tree-generation-active' : '',
            groupComplete ? 'tree-generation-complete' : '',
          ].filter(Boolean).join(' ');

          return (
            <div className={generationClasses} key={generation}>
              <div className="tree-gen-head">
                <strong className="tree-gen-label">{label}</strong>
                <small className="tree-gen-count">{completed} / {sortedGroup.length} 完了</small>
              </div>
              <div className="tree-progress" aria-hidden="true">
                <div className="tree-progress-bar" style={{ width: percent + '%' }} />
              </div>
              <ol className="tree-children" aria-label={label}>
                {sortedGroup.map(child => renderNode(child, false, false, nextSeen))}
              </ol>
            </div>
          );
        })}
      </li>
    );
  };

  return (
    <aside className="tree" id="run-tree">
      <div className="tree-head">
        <h3 className="tree-title">
          <TreeHeaderMark active={hasActiveRun} />
          <span>実行ツリー</span>
        </h3>
        {hasActiveRun ? (
          <span className="tree-summary tree-summary-live">
            <span className="tree-live-dot" aria-hidden="true" />
            進行中
          </span>
        ) : orderedRoots.length > 0 ? (
          <span className="tree-summary">{orderedRoots.length} 件</span>
        ) : null}
      </div>

      {orderedRoots.length > 0 ? (
        <ol className="tree-list">
          {orderedRoots.map((run, index) => renderNode(run, true, index === 0, new Set()))}
        </ol>
      ) : (
        <div className="tree-empty">
          <EmptyMark />
          <div className="tree-empty-copy">
            <p className="tree-empty-title">実行はまだありません</p>
            <p className="tree-empty-desc">実行すると、親 Bot と委任先の進捗がここに表示されます。</p>
          </div>
        </div>
      )}
    </aside>
  );
}
