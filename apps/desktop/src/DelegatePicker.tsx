import type { Bot } from '@turnstone/shared';
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Avatar, Modal } from './elements.js';
import './delegate-picker.css';

const MAX_DELEGATES = 8;

const PROVIDER_SEARCH_TERMS: Record<string, string> = {
  mock: 'mock ローカルデモ',
  openai: 'openai api',
  chatgpt: 'chatgpt subscription',
};

function normalizeText(value: string) {
  return value.normalize('NFKC').toLocaleLowerCase('ja-JP');
}

function DelegateIcon() {
  return (
    <svg
      aria-hidden="true"
      className="dp-icon"
      width="15"
      height="15"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="4.5" cy="10" r="2.1" />
      <circle cx="15.5" cy="5.5" r="2.1" />
      <circle cx="15.5" cy="14.5" r="2.1" />
      <path d="M6.6 10h2.8a2 2 0 0 0 2-2V7.5a2 2 0 0 1 2-2" />
      <path d="M9.4 10a2 2 0 0 1 2 2v.5a2 2 0 0 0 2 2" />
    </svg>
  );
}

function SearchIcon() {
  return (
    <svg
      aria-hidden="true"
      className="dp-icon"
      width="15"
      height="15"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="9" cy="9" r="5.5" />
      <path d="m13.2 13.2 3.6 3.6" />
    </svg>
  );
}

function ClearIcon() {
  return (
    <svg
      aria-hidden="true"
      className="dp-icon"
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
    >
      <path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg
      aria-hidden="true"
      className="dp-icon"
      width="11"
      height="11"
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.1"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M2.8 7.3 5.6 10.1 11.2 4.2" />
    </svg>
  );
}

function InfoIcon() {
  return (
    <svg
      aria-hidden="true"
      className="dp-icon"
      width="15"
      height="15"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <circle cx="10" cy="10" r="7.5" />
      <path d="M10 9.2v4.3" />
      <circle cx="10" cy="6.4" r="0.85" fill="currentColor" stroke="none" />
    </svg>
  );
}

function EmptyBotsIcon() {
  return (
    <svg
      aria-hidden="true"
      className="dp-empty-icon"
      width="28"
      height="28"
      viewBox="0 0 32 32"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <rect x="4.5" y="7.5" width="12" height="12" rx="3.5" />
      <rect x="15.5" y="12.5" width="12" height="12" rx="3.5" />
    </svg>
  );
}

export function DelegatePicker({ bots, selected, onChange }: {
  bots: Bot[];
  selected: string[];
  onChange: (ids: string[]) => void;
}) {
  const baseId = useId();
  const triggerDescId = `${baseId}-count`;
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Set<string>>(() => new Set());
  const [query, setQuery] = useState('');
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const checkboxRefs = useRef<Map<string, HTMLInputElement>>(new Map());
  const wasOpen = useRef(false);

  const orderedBots = useMemo(
    () => bots.toSorted((a, b) => a.createdAt - b.createdAt),
    [bots],
  );

  const activeSelectedIds = useMemo(() => {
    const selectedSet = new Set(selected);
    return orderedBots
      .filter(bot => selectedSet.has(bot.id))
      .slice(0, MAX_DELEGATES)
      .map(bot => bot.id);
  }, [orderedBots, selected]);

  const activeCount = activeSelectedIds.length;

  const draftSelectedIds = useMemo(
    () => orderedBots.filter(bot => draft.has(bot.id)).slice(0, MAX_DELEGATES).map(bot => bot.id),
    [orderedBots, draft],
  );

  const draftSet = useMemo(() => new Set(draftSelectedIds), [draftSelectedIds]);
  const draftCount = draftSelectedIds.length;
  const atLimit = draftCount >= MAX_DELEGATES;

  const filteredBots = useMemo(() => {
    const needle = normalizeText(query.trim());
    if (!needle) return orderedBots;
    return orderedBots.filter(bot => {
      const haystack = normalizeText(
        `${bot.name} ${bot.provider} ${PROVIDER_SEARCH_TERMS[bot.provider] ?? ''} ${bot.model}`,
      );
      return haystack.includes(needle);
    });
  }, [orderedBots, query]);

  useEffect(() => {
    if (open) {
      wasOpen.current = true;
      searchRef.current?.focus();
      return;
    }
    if (wasOpen.current) {
      wasOpen.current = false;
      triggerRef.current?.focus();
    }
  }, [open]);

  function openModal() {
    setDraft(new Set(activeSelectedIds));
    setQuery('');
    setOpen(true);
  }

  function handleCancel() {
    setOpen(false);
    setQuery('');
  }

  function handleApply() {
    onChange(draftSelectedIds);
    setOpen(false);
    setQuery('');
  }

  function handleClear() {
    setDraft(new Set());
  }

  function toggleBot(id: string) {
    setDraft(current => {
      const valid = orderedBots.filter(bot => current.has(bot.id)).map(bot => bot.id);
      const next = new Set(valid.slice(0, MAX_DELEGATES));
      if (next.has(id)) {
        next.delete(id);
        return next;
      }
      if (next.size >= MAX_DELEGATES) return current;
      next.add(id);
      return next;
    });
  }

  function focusItemFrom(start: number, step: 1 | -1): boolean {
    for (let i = start; i >= 0 && i < filteredBots.length; i += step) {
      const candidate = filteredBots[i];
      if (!candidate) continue;
      const input = checkboxRefs.current.get(candidate.id);
      if (input && !input.disabled) {
        input.focus();
        input.scrollIntoView({ block: 'nearest' });
        return true;
      }
    }
    return false;
  }

  function handleModalKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (!e.nativeEvent.isComposing && e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      e.stopPropagation();
      handleApply();
    }
  }

  function handleSearchKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      focusItemFrom(0, 1);
    } else if (!e.nativeEvent.isComposing && e.key === 'Enter' && !e.metaKey && !e.ctrlKey) {
      e.preventDefault();
    }
  }

  function handleItemKeyDown(e: KeyboardEvent<HTMLInputElement>, index: number) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      focusItemFrom(index + 1, 1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!focusItemFrom(index - 1, -1)) searchRef.current?.focus();
    } else if (e.key === 'Home') {
      e.preventDefault();
      focusItemFrom(0, 1);
    } else if (e.key === 'End') {
      e.preventDefault();
      focusItemFrom(filteredBots.length - 1, -1);
    }
  }

  return (
    <span className="dp-root">
      <button
        ref={triggerRef}
        type="button"
        className={activeCount > 0 ? 'dp-trigger dp-trigger-active' : 'dp-trigger'}
        aria-label="委任先を選択"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-describedby={activeCount > 0 ? triggerDescId : undefined}
        onClick={openModal}
      >
        <DelegateIcon />
        <span className="dp-trigger-text">
          {activeCount > 0 ? '委任先' : '委任先を選択'}
        </span>
        {activeCount > 0 && (
          <span className="dp-trigger-count" aria-hidden="true">{activeCount}</span>
        )}
      </button>
      {activeCount > 0 && (
        <span id={triggerDescId} className="dp-sr-only">
          {activeCount} 体の Bot を委任先に選択中
        </span>
      )}
      {open && (
        <Modal title="委任先を選択" close={handleCancel}>
          <div className="dp-modal" onKeyDown={handleModalKeyDown}>
            {orderedBots.length > 0 && (
              <>
                <div className="dp-search">
                  <span className="dp-search-icon">
                    <SearchIcon />
                  </span>
                  <input
                    ref={searchRef}
                    type="search"
                    className="dp-search-input"
                    aria-label="委任先を検索"
                    placeholder="名前・プロバイダー・モデルで検索…"
                    value={query}
                    onChange={e => setQuery(e.target.value)}
                    onKeyDown={handleSearchKeyDown}
                  />
                  {query && (
                    <button
                      type="button"
                      className="dp-search-clear"
                      aria-label="検索語を消去"
                      onClick={() => {
                        setQuery('');
                        searchRef.current?.focus();
                      }}
                    >
                      <ClearIcon />
                    </button>
                  )}
                </div>
                <div className="dp-toolbar">
                  <div className="dp-status" aria-live="polite">
                    <span className="dp-counter">
                      <strong>{draftCount}</strong> / {MAX_DELEGATES} 体を選択
                    </span>
                    {atLimit && <span className="dp-limit-tag">上限</span>}
                    {query.trim() && (
                      <span className="dp-filter-count">{filteredBots.length} 件表示</span>
                    )}
                  </div>
                  <button
                    type="button"
                    className="dp-clear-btn"
                    disabled={draftCount === 0}
                    onClick={handleClear}
                  >
                    選択をクリア
                  </button>
                </div>
              </>
            )}

            <div className="dp-list-frame">
              {orderedBots.length === 0 ? (
                <div className="dp-empty">
                  <EmptyBotsIcon />
                  <p className="dp-empty-title">委任できる Bot がありません</p>
                  <p className="dp-empty-body">
                    別の Bot を作成すると、同じ依頼を並列で委任できます。
                  </p>
                </div>
              ) : filteredBots.length === 0 ? (
                <div className="dp-empty">
                  <p className="dp-empty-title">
                    「{query.trim()}」に一致する Bot が見つかりません
                  </p>
                  <button
                    type="button"
                    className="dp-reset-btn"
                    onClick={() => {
                      setQuery('');
                      searchRef.current?.focus();
                    }}
                  >
                    検索をリセット
                  </button>
                </div>
              ) : (
                <ul className="dp-list" aria-label="委任先の候補">
                  {filteredBots.map((bot, index) => {
                    const trimmedName = bot.name.trim() || bot.name;
                    const metaLabel = bot.provider === 'mock' ? 'ローカルデモ' :
                      (bot.provider === 'openai' ? 'OpenAI API' : 'ChatGPT') + ' · ' + bot.model;
                    const isChecked = draftSet.has(bot.id);
                    const isDisabled = atLimit && !isChecked;
                    const checkboxId = `${baseId}-b-${index}`;
                    const metaId = `${baseId}-m-${index}`;
                    const avatarBot = trimmedName === bot.name ? bot : { ...bot, name: trimmedName };
                    const rowClass = [
                      'dp-row',
                      isChecked ? 'dp-row-selected' : '',
                      isDisabled ? 'dp-row-disabled' : '',
                    ].filter(Boolean).join(' ');

                    return (
                      <li key={bot.id} className="dp-item">
                        <label htmlFor={checkboxId} className={rowClass}>
                          <span className="dp-check-wrap">
                            <input
                              ref={el => {
                                if (el) checkboxRefs.current.set(bot.id, el);
                                else checkboxRefs.current.delete(bot.id);
                              }}
                              id={checkboxId}
                              type="checkbox"
                              className="dp-checkbox"
                              aria-label={bot.name}
                              aria-describedby={metaId}
                              checked={isChecked}
                              disabled={isDisabled}
                              onChange={() => toggleBot(bot.id)}
                              onKeyDown={e => handleItemKeyDown(e, index)}
                            />
                            {isChecked && (
                              <span className="dp-check-mark" aria-hidden="true">
                                <CheckIcon />
                              </span>
                            )}
                          </span>
                          <Avatar bot={avatarBot} />
                          <span className="dp-bot-info">
                            <span className="dp-bot-name" title={trimmedName}>
                              {trimmedName}
                            </span>
                            <span id={metaId} className="dp-bot-meta" title={metaLabel}>
                              {metaLabel}
                            </span>
                          </span>
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div className="dp-note" role="note">
              <span className="dp-note-icon">
                <InfoIcon />
              </span>
              <p>
                選択した Bot に同じ依頼を同時に送ります。外部プロバイダーの実行には、個別の承認が必要です。
              </p>
            </div>

            <div className="dp-footer">
              <button type="button" className="dp-btn dp-btn-secondary" onClick={handleCancel}>
                キャンセル
              </button>
              <button type="button" className="dp-btn dp-btn-primary" onClick={handleApply}>
                選択を反映
              </button>
            </div>
          </div>
        </Modal>
      )}
    </span>
  );
}
