import type { Bot, BrainChange, BrainEntry, BrainResult, BrainScope, BrainSnapshot } from '@turnstone/shared';
import { useEffect, useRef, useState } from 'react';
import type { WorkspaceBridge } from './bridge.js';
import { Icon } from './elements.js';

export interface ConflictItem {
  key: string;
  id: string;
  reason: BrainResult['conflicts'][number]['reason'];
  markdown?: string | undefined;
}

export function diff(base: BrainEntry[], draft: BrainEntry[]): BrainChange[] {
  const original = new Map(base.map(entry => [entry.id, entry.markdown]));
  const ids = new Set(draft.map(entry => entry.id));
  return [
    ...base.filter(entry => !ids.has(entry.id)).map(({ id }) => ({ op: 'delete' as const, id })),
    ...draft.filter(entry => original.get(entry.id) !== entry.markdown)
      .map(entry => ({ op: 'put' as const, entry })),
  ];
}

function nextEntryId(base: BrainSnapshot | undefined, draft: BrainEntry[]): string {
  const used = new Set([
    ...draft.map(entry => entry.id),
    ...(base?.entries.map(entry => entry.id) ?? []),
    ...(base?.tombstones.map(entry => entry.id) ?? []),
  ]);
  let id = crypto.randomUUID();
  while (used.has(id)) id = crypto.randomUUID();
  return id;
}

export function reconcile(
  base: BrainSnapshot,
  draft: BrainEntry[],
  latest: BrainSnapshot,
): { draft: BrainEntry[]; conflicts: ConflictItem[] } {
  if (latest.digest === base.digest && latest.revision === base.revision) {
    return { draft, conflicts: [] };
  }
  const original = new Map(base.entries.map(entry => [entry.id, entry.markdown]));
  const proposed = new Map(draft.map(entry => [entry.id, entry.markdown]));
  const disk = new Map(latest.entries.map(entry => [entry.id, entry.markdown]));
  const deleted = new Set(latest.tombstones.map(item => item.id));
  const conflicts: ConflictItem[] = [];
  const next: BrainEntry[] = [];

  for (const entry of latest.entries) {
    const { id, markdown } = entry;
    const user = proposed.get(id);
    if (!original.has(id)) {
      if (user !== undefined && user !== markdown) {
        conflicts.push({ key: crypto.randomUUID(), id, reason: 'concurrent_edit', markdown: user });
      }
      next.push(entry);
      continue;
    }
    const before = original.get(id)!;
    if (user === undefined) {
      if (markdown !== before) {
        conflicts.push({ key: crypto.randomUUID(), id, reason: 'concurrent_edit' });
        next.push(entry);
      }
    } else if (user === before || user === markdown) {
      next.push(entry);
    } else if (markdown === before) {
      next.push({ id, markdown: user });
    } else {
      conflicts.push({ key: crypto.randomUUID(), id, reason: 'concurrent_edit', markdown: user });
      next.push(entry);
    }
  }

  for (const entry of draft) {
    if (disk.has(entry.id)) continue;
    const before = original.get(entry.id);
    if (before !== undefined) {
      if (entry.markdown !== before) {
        conflicts.push({ key: crypto.randomUUID(), id: entry.id, reason: 'deleted', markdown: entry.markdown });
      }
    } else if (deleted.has(entry.id)) {
      conflicts.push({ key: crypto.randomUUID(), id: entry.id, reason: 'deleted', markdown: entry.markdown });
    } else {
      next.push(entry);
    }
  }

  return { draft: next, conflicts };
}

export function Conflicts({ result, draft, items, disabled, copy, move, dismiss }: {
  result?: BrainResult | undefined;
  draft?: BrainEntry[] | undefined;
  items?: ConflictItem[] | undefined;
  disabled?: boolean | undefined;
  copy?: ((key: string) => void) | undefined;
  move?: ((key: string) => void) | undefined;
  dismiss?: ((key: string) => void) | undefined;
}) {
  const list: ConflictItem[] = items ?? (result?.conflicts ?? []).map(({ id, reason }) => ({
    key: id, id, reason, markdown: draft?.find(e => e.id === id)?.markdown,
  }));
  if (!list.length) return null;
  return <section role="alert" className="conflict">
    <strong>別の編集と競合しました</strong>
    <p>保存済みの内容を残しています。提案を別の項目に移すか、複製して比較できます。</p>
    {list.map(({ key, id, reason, markdown }) => <div key={key}>
      <div className="row">
        <b title={id}>{reason === 'deleted' ? '削除済み' : '同時編集'} · {id.slice(0, 8)}</b>
        {(copy || move || dismiss) && <div className="actions">
          {markdown !== undefined && copy && <button type="button" className="small" disabled={disabled}
            title="提案を残し、新しい項目にも同じ内容を追加" onClick={() => copy(key)}>下書きに複製</button>}
          {markdown !== undefined && move && <button type="button" className="small" disabled={disabled}
            title="提案を新しい項目に移して、この競合を閉じる" onClick={() => move(key)}>下書きへ移動</button>}
          {dismiss && <button type="button" className="small" disabled={disabled}
            onClick={() => dismiss(key)}>解決済みにする</button>}
        </div>}
      </div>
      <pre>{markdown ?? '削除を提案'}</pre>
    </div>)}
  </section>;
}

function FileEditor({ api, scope }: { api: WorkspaceBridge; scope: BrainScope }) {
  const [base, setBase] = useState<BrainSnapshot>();
  const [draft, setDraft] = useState<BrainEntry[]>([]);
  const [conflicts, setConflicts] = useState<ConflictItem[]>([]);
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [revision, refresh] = useState(0);
  const botId = scope.kind === 'bot' ? scope.botId : undefined;
  const current = useRef({ base, draft });
  current.current = { base, draft };
  const previousBotId = useRef(botId);

  useEffect(() => {
    let active = true;
    const reset = previousBotId.current !== botId;
    previousBotId.current = botId;
    if (reset) {
      setBase(undefined);
      setDraft([]);
      setConflicts([]);
    }
    setLoading(true);
    setError('');
    void api.readBrain(botId ? { kind: 'bot', botId } : { kind: 'shared' }).then(value => {
      if (!active) return;
      const snapshot = reset ? undefined : current.current.base;
      if (!snapshot) {
        setBase(value);
        setDraft(value.entries);
        return;
      }
      const next = reconcile(snapshot, current.current.draft, value);
      setBase(value);
      setDraft(next.draft);
      if (next.conflicts.length) setConflicts(items => [...items, ...next.conflicts]);
    }).catch(error => {
      if (active) setError(error instanceof Error && error.message.includes('masked_brain')
        ? '機密情報を含むため表示できません。元ファイルを直接編集してください。'
        : 'ファイルを開けません。接続とファイル形式を確認してください。');
    })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [api, botId, revision]);

  const changes = base ? diff(base.entries, draft) : [];
  function addProposal(markdown: string) {
    setDraft(items => [...items, { id: nextEntryId(current.current.base, items), markdown }]);
  }
  function copyProposal(key: string) {
    const item = conflicts.find(entry => entry.key === key);
    if (item?.markdown !== undefined) addProposal(item.markdown);
  }
  function moveProposal(key: string) {
    const item = conflicts.find(entry => entry.key === key);
    if (item?.markdown === undefined) return;
    addProposal(item.markdown);
    setConflicts(items => items.filter(entry => entry.key !== key));
  }
  function dismissConflict(key: string) {
    setConflicts(items => items.filter(entry => entry.key !== key));
  }
  async function save() {
    if (!base || saving || loading || !changes.length) return;
    setSaving(true);
    setError('');
    try {
      const result = await api.commitBrain({ base, changes }, crypto.randomUUID());
      const added: ConflictItem[] = result.conflicts.map(({ id, reason }) => ({
        key: crypto.randomUUID(),
        id,
        reason,
        markdown: draft.find(e => e.id === id)?.markdown,
      }));
      setBase(result.snapshot);
      setDraft(result.snapshot.entries);
      if (added.length) setConflicts(items => [...items, ...added]);
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (message.includes('masked_brain')) {
        setError('機密情報の可能性があるため保存を中止しました。下書きの内容を確認してください。');
      } else if (message.includes('masked_result')) {
        setError('保存処理後のファイルに機密情報が含まれるため表示できません。元ファイルで結果を確認してください。');
      } else {
        setError('保存できませんでした。下書きはそのままです。接続と競合を確認してください。');
      }
    } finally { setSaving(false); }
  }

  return <>
    <div className="row file"><Icon name="file"/><code>{botId ? 'brain/bots/' + botId + '.md' : 'brain/shared.md'}</code>
      {base && <small>rev. {base.revision}</small>}
      <button className="bare" disabled={saving || loading} onClick={() => refresh(n => n + 1)}><Icon name="refresh"/>再読込</button>
    </div>
    {error && <p role="alert">{error}</p>}
    {!!conflicts.length && <Conflicts items={conflicts} disabled={saving || loading}
      copy={copyProposal} move={moveProposal} dismiss={dismissConflict}/>}
    {loading && <p>読み込み中…</p>}
    {base && <fieldset disabled={saving || loading} data-dirty={!!changes.length || !!conflicts.length}>
      {!draft.length && <div className="brain-blank">
        <Icon name="brain"/>
        <strong>まだ記憶がありません</strong>
        <p>{botId ? 'この Bot に任せる仕事や、回答の形式を記録できます。' :
          'チームの共通ルールや用語を Markdown で記録できます。'}</p>
      </div>}
      {draft.map(({ id, markdown }, index) => <div className="card" key={id} data-entry-id={id}>
        <div className="row"><strong title={'<!-- entry:' + id + ' -->'}>記憶 {index + 1}</strong>
          <button className="small" onClick={() => setDraft(draft.filter(entry => entry.id !== id))}>削除</button>
        </div>
        <textarea aria-label={'記憶 ' + (index + 1)} rows={5} value={markdown} placeholder="Markdown で入力…"
          onChange={e => setDraft(draft.map(item => item.id === id ? { id, markdown: e.target.value } : item))}/>
      </div>)}
      <div className="actions">
        <button onClick={() => setDraft(items => [...items, { id: nextEntryId(base, items), markdown: '' }])}>
          <Icon name="plus"/>項目を追加</button>
        <button disabled={!changes.length} onClick={() => setDraft(base.entries)}>元に戻す</button>
        <button disabled={!changes.length || draft.some(entry => !entry.markdown.trim())}
          onClick={save} className="primary">{saving ? '保存中…' : '変更を保存'}</button>
      </div>
    </fieldset>}
  </>;
}

export function Brain({ api, bot }: { api: WorkspaceBridge; bot?: Bot | undefined }) {
  const [personal, setPersonal] = useState(false);
  return <section className="scroll"><div className="page brain-page">
    <h2>Brain</h2><p>共有の記憶は全 Bot が、個別の記憶はその Bot だけが参照します。</p>
    <div className="tabs">
      <button aria-pressed={!personal} onClick={() => setPersonal(false)}>共有 Brain</button>
      {bot && <button aria-pressed={personal} onClick={() => setPersonal(true)}>{bot.name} の記憶</button>}
    </div>
    <div hidden={personal}><FileEditor api={api} scope={{ kind: 'shared' }}/></div>
    {bot && <div hidden={!personal}><FileEditor key={bot.id} api={api} scope={{ kind: 'bot', botId: bot.id }}/></div>}
  </div></section>;
}
