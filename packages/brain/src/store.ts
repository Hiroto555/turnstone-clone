import { isDeepStrictEqual } from 'node:util';
import {
  BrainCommitSchema, BrainResultSchema, IdSchema,
  type BrainResult, type BrainScope, type BrainSnapshot, type BrainStore,
} from '@turnstone/shared';
import { checkScope, digest, parseDocumentFile, serialize } from './document.js';
import { atomicWrite, cleanupInterruptedWrites, profileRoot, readText, scopeFile, serialized, type PublicationPhase, type ScopeFile } from './files.js';
import { confirm, load, readJournal, saveJournal } from './journal.js';
import { merge, type Commit } from './merge.js';
import { Watcher } from './watcher.js';

export interface BrainOptions {
  /** Restrict private operations to the authenticated bot. Omit only for the trusted Core. */
  botId?: string;
  onWatchError?: (error: unknown) => void;
  onPublication?: (scope: BrainScope, phase: PublicationPhase) => void;
}

export class FileBrainStore implements BrainStore {
  readonly #root: string;
  readonly #botId: string | undefined;
  readonly #watchers = new Map<string, Watcher>();
  readonly #recovered = new Set<string>();
  readonly #onError: (error: unknown) => void;
  readonly #onPublication: BrainOptions['onPublication'];

  constructor(profileDir: string, options: BrainOptions = {}) {
    this.#botId = options.botId === undefined ? undefined : IdSchema.parse(options.botId);
    this.#root = profileRoot(profileDir);
    this.#onPublication = options.onPublication;
    this.#onError = options.onWatchError ?? (() => process.emitWarning('Brain watch failed'));
  }

  #file(scope: BrainScope) {
    return scopeFile(this.#root, scope, this.#botId);
  }

  async #load(file: ScopeFile, base?: BrainSnapshot) {
    // Resolve pending publication durably before cleaning up its staging evidence.
    const loaded = await load(file, base);
    if (!this.#recovered.has(file.path)) {
      await cleanupInterruptedWrites(file);
      this.#recovered.add(file.path);
    }
    this.#watchers.get(file.path)?.observe(loaded.snapshot, loaded.external);
    return loaded;
  }

  async read(scope: BrainScope) {
    const file = this.#file(scope);
    return serialized(file.path, async () => (await this.#load(file)).snapshot);
  }

  async commit(input: Commit, idempotencyKey?: string): Promise<BrainResult> {
    const proposal = BrainCommitSchema.parse(input);
    const { base } = proposal;
    const file = this.#file(base.scope);
    checkScope(file.scope, base);
    const key = idempotencyKey === undefined ? null : digest(idempotencyKey);
    const request = digest(JSON.stringify(proposal));

    return serialized(file.path, async () => {
      for (let attempt = 0; attempt < 5; attempt++) {
        const { snapshot, document, state, text } = await this.#load(file, base);
        if (state.uncertain.includes(key ?? request)) throw new Error('Ambiguous Brain publication');
        const receipt = state.receipts.find(r => r.key === key);
        if (receipt) {
          if (receipt.request !== request) throw new Error('Brain idempotency key reused');
          return receipt.result;
        }
        const result = BrainResultSchema.parse(merge(proposal, snapshot, text === null));
        const pending = { key, request, result };
        if (result.snapshot.revision === snapshot.revision) {
          if (key !== null) {
            state.receipts.push(pending);
            await saveJournal(file, state);
          }
          return result;
        }

        const next = serialize(document, result.snapshot);
        result.snapshot.digest = digest(next);
        if (!isDeepStrictEqual(parseDocumentFile(file.scope, next).snapshot, result.snapshot)) {
          throw new Error('Lossy Brain serialization');
        }
        if (text !== null) await atomicWrite(file.previous, text);
        const published = await atomicWrite(file.path, next, async staged => {
          state.pending = { ...pending, staged };
          await saveJournal(file, state);
          const latest = await readText(file.path);
          return digest(latest ?? '') === snapshot.digest && (latest === null) === (text === null);
        }, phase => this.#onPublication?.(file.scope, phase), async () => {
          // A failed withdrawal leaves a stage to reclaim on the next load,
          // even when this same store handles the retry.
          this.#recovered.delete(file.path);
          state.pending = null;
          await saveJournal(file, state);
        });
        if (!published) continue;
        this.#watchers.get(file.path)?.published(result.snapshot.digest);
        confirm(state, pending);
        await saveJournal(file, state);
        return result;
      }
      throw new Error('Brain changed repeatedly during commit');
    });
  }

  /** Called only after Core has durably stored this operation's response. */
  async acknowledge(scope: BrainScope, idempotencyKey: string) {
    const file = this.#file(scope);
    const key = digest(idempotencyKey);
    await serialized(file.path, async () => {
      const state = await readJournal(file);
      if (state?.receipts.some(r => r.key === key)) {
        state.receipts = state.receipts.filter(r => r.key !== key);
        await saveJournal(file, state);
      }
    });
  }

  watch(scope: BrainScope, listener: (snapshot: BrainSnapshot) => void) {
    const file = this.#file(scope);
    let watcher = this.#watchers.get(file.path);
    if (!watcher) {
      watcher = new Watcher(file, () => this.read(file.scope), this.#onError);
      this.#watchers.set(file.path, watcher);
    }
    return watcher.subscribe(listener, () => this.#watchers.delete(file.path));
  }
}

export function createBrainStore(profileDir: string, options?: BrainOptions) {
  return new FileBrainStore(profileDir, options);
}
