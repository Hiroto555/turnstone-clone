import type { Bot, BrainChange, BrainEntry, BrainResult, BrainScope, BrainSnapshot } from '@turnstone/shared';
import { useEffect, useState } from 'react';
import type { WorkspaceBridge } from './bridge.js';
import { Icon } from './elements.js';

export function diff(base: BrainEntry[], draft: BrainEntry[]): BrainChange[] {
  const original = new Map(base.map(entry => [entry.id, entry.markdown]));
  const ids = new Set(draft.map(entry => entry.id));
  return [
    ...base.filter(entry => !ids.has(entry.id)).map(({ id }) => ({ op: 'delete' as const, id })),
    ...draft.filter(entry => original.get(entry.id) !== entry.markdown)
      .map(entry => ({ op: 'put' as const, entry })),
  ];
}

export function Conflicts({ result, draft }: { result: BrainResult; draft: BrainEntry[] }) {
  return <section role="alert" className="conflict">
    <strong>別の編集と競合しました</strong>
    <p>競合した項目はディスクの内容を優先しました。下書きを確認して、必要な変更だけを反映してください。</p>
    {result.conflicts.map(({ id, reason }) => <div key={id}>
      <b>{id} · {reason === 'deleted' ? '削除済み' : '同時編集'}</b>
      <pre>{draft.find(e => e.id === id)?.markdown ?? '削除を提案'}</pre>
    </div>)}
  </section>;
}

function FileEditor({ api, scope }: { api: WorkspaceBridge; scope: BrainScope }) {
  const [base, setBase] = useState<BrainSnapshot>();
  const [draft, setDraft] = useState<BrainEntry[]>([]);
  const [conflict, setConflict] = useState<{ result: BrainResult; draft: BrainEntry[] }>();
  const [saving, setSaving] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [revision, refresh] = useState(0);
  const botId = scope.kind === 'bot' ? scope.botId : undefined;
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError('');
    void api.readBrain(botId ? { kind: 'bot', botId } : { kind: 'shared' }).then(value => {
      if (!active) return;
      setBase(value);
      setDraft(value.entries);
    }).catch(error => {
      if (active) setError(error instanceof Error && error.message.includes('masked_brain')
        ? '機密情報を含むため表示できません。元ファイルを直接編集してください。'
        : 'ファイルを開けません。接続とファイル形式を確認してください。');
    })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [api, botId, revision]);
  const changes = base ? diff(base.entries, draft) : [];
  async function save() {
    if (!base || saving || !changes.length) return;
    setSaving(true);
    setError('');
    try {
      const result = await api.commitBrain({ base, changes }, crypto.randomUUID());
      setBase(result.snapshot);
      setDraft(result.snapshot.entries);
      setConflict(result.conflicts.length ? { result, draft } : undefined);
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
    <div className="row file"><code>{botId ? 'brain/bots/' + botId + '.md' : 'brain/shared.md'}</code>
      {base && <small>rev. {base.revision}</small>}
      <button disabled={!!changes.length || saving || loading} onClick={() => refresh(n => n + 1)}>再読込</button>
    </div>
    {error && <p role="alert">{error}</p>}
    {conflict && <Conflicts {...conflict}/>}
    {loading && <p>読み込み中…</p>}
    {base && <fieldset disabled={saving || loading} data-dirty={!!changes.length || !!conflict}>
      {!draft.length && <p>まだ記憶がありません。項目ごとに Markdown で記録できます。</p>}
      {draft.map(({ id, markdown }, index) => <div className="card" key={id}>
        <div className="row"><code>{'<!-- entry:' + id + ' -->'}</code>
          <button className="small" onClick={() => setDraft(draft.filter(entry => entry.id !== id))}>削除</button>
        </div>
        <textarea aria-label={'記憶 ' + (index + 1)} rows={5} value={markdown} placeholder="Markdown で入力…"
          onChange={e => setDraft(draft.map(item => item.id === id ? { id, markdown: e.target.value } : item))}/>
      </div>)}
      <div className="actions">
        <button onClick={() => setDraft([...draft, { id: crypto.randomUUID(), markdown: '' }])}>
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
  return <section className="scroll"><div className="page">
    <h2>Brain</h2><p>共有ファイルは全 Bot から、個別の記憶はその Bot だけが参照します。</p>
    <div className="tabs">
      <button aria-pressed={!personal} onClick={() => setPersonal(false)}>共有 Brain</button>
      {bot && <button aria-pressed={personal} onClick={() => setPersonal(true)}>{bot.name} の記憶</button>}
    </div>
    <div hidden={personal}><FileEditor api={api} scope={{ kind: 'shared' }}/></div>
    {bot && <div hidden={!personal}><FileEditor api={api} scope={{ kind: 'bot', botId: bot.id }}/></div>}
  </div></section>;
}
