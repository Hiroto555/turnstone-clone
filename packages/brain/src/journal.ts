import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import {
  BrainResultSchema, BrainSnapshotSchema, type BrainResult, type BrainSnapshot,
} from '@turnstone/shared';
import { checkScope, digest, parseDocumentFile } from './document.js';
import { atomicWrite, readText, stillStaged, type ScopeFile, type StagedFile } from './files.js';

type Receipt = {
  key: string | null;
  request: string;
  result: BrainResult;
};

export type Journal = {
  current: BrainSnapshot;
  pending: (Receipt & { staged?: StagedFile }) | null;
  receipts: Receipt[];
  uncertain: string[];
};

// Retain IDs, not another copy of the user's notes.
export function index(snapshot: BrainSnapshot): BrainSnapshot {
  return { ...snapshot, entries: snapshot.entries.map(({ id }) => ({ id, markdown: '' })) };
}

export async function readJournal(file: ScopeFile): Promise<Journal | null> {
  const raw = await readText(file.state);
  if (raw === null) return null;
  const state: Journal = JSON.parse(raw);
  state.current = BrainSnapshotSchema.parse(state.current);
  checkScope(file.scope, state.current);
  if (!Array.isArray(state.receipts) || !Array.isArray(state.uncertain) ||
      state.uncertain.some(key => typeof key !== 'string')) {
    throw new Error('Invalid Brain journal');
  }
  for (const receipt of [...state.receipts, ...(state.pending === null ? [] : [state.pending])]) {
    if (typeof receipt.request !== 'string' || (receipt.key !== null && typeof receipt.key !== 'string')) {
      throw new Error('Invalid Brain receipt');
    }
    receipt.result = BrainResultSchema.parse(receipt.result);
    checkScope(file.scope, receipt.result.snapshot);
  }
  return state;
}

export function saveJournal(file: ScopeFile, state: Journal) {
  return atomicWrite(file.state, JSON.stringify(state));
}

export function confirm(state: Journal, receipt: Receipt) {
  state.current = index(receipt.result.snapshot);
  if (receipt.key !== null) state.receipts.push(receipt);
  state.pending = null;
}

function reconcile(disk: BrainSnapshot, previous: BrainSnapshot, base?: BrainSnapshot) {
  let revision = Math.max(disk.revision, previous.revision + Number(previous.digest !== disk.digest));
  const live = new Set(disk.entries.map(e => e.id));
  const deleted = new Map(previous.tombstones.map(t => [t.id, t]));
  for (const t of [...disk.tombstones, ...(base?.tombstones ?? [])]) {
    if (!deleted.has(t.id)) deleted.set(t.id, t);
  }
  // Core authenticates bases. They can outlive a restored or rebuilt index.
  for (const { id } of [...previous.entries, ...(base?.entries ?? [])]) {
    if (!live.has(id) && !deleted.has(id)) {
      revision = Math.max(revision, previous.revision + 1, (base?.revision ?? 0) + 1);
      deleted.set(id, { id, revision, deletedAt: Date.now() });
    }
  }
  // An external edit cannot silently re-use an ID retired in the sidecar.
  return BrainSnapshotSchema.parse({ ...disk, revision, tombstones: [...deleted.values()] });
}

async function stableText(path: string, known: string) {
  let candidate = await readText(path);
  for (let i = 0; i < 4; i++) {
    if (digest(candidate ?? '') === known) return candidate;
    // In-place writes may expose a valid prefix; replace-by-unlink may briefly
    // expose no file. Require a second matching read before retiring IDs.
    await delay(candidate === null ? 100 : 20);
    const next = await readText(path);
    if (candidate === next) return candidate;
    candidate = next;
  }
  throw new Error('Brain file did not stabilize');
}

export async function load(file: ScopeFile, base?: BrainSnapshot) {
  const existing = await readJournal(file);
  const text = await stableText(file.path, existing?.current.digest ?? base?.digest ?? digest(''));
  const document = parseDocumentFile(file.scope, text);
  const disk = document.snapshot;
  const state: Journal = existing ?? {
    current: index(base ?? disk), pending: null, receipts: [], uncertain: [],
  };
  const pending = state.pending;
  if (pending) {
    if (pending.result.snapshot.digest === disk.digest) {
      confirm(state, pending);
    } else if (state.current.digest !== disk.digest && !stillStaged(file.path, pending.staged)) {
      // A third version appeared during recovery. Do not replay this request
      // automatically; remember potentially published IDs that vanished too.
      state.uncertain.push(pending.key ?? pending.request);
      const ids = new Set(state.current.entries.map(e => e.id));
      for (const { id } of pending.result.snapshot.entries) {
        if (!ids.has(id)) state.current.entries.push({ id, markdown: '' });
      }
    }
    state.pending = null;
  }
  if (base && (base.revision > Math.max(state.current.revision, disk.revision) ||
      (base.digest === disk.digest && !isDeepStrictEqual(base.entries, disk.entries)))) {
    throw new Error('Invalid Brain base');
  }
  const snapshot = reconcile(disk, state.current, base);
  const current = index(snapshot);
  const external = (existing ? state.current.digest : digest('')) !== disk.digest;
  if (!existing || pending || !isDeepStrictEqual(current, state.current)) {
    state.current = current;
    await saveJournal(file, state);
  }
  return { document, text, snapshot, state, external };
}
