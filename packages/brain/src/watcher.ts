import fs, { type FSWatcher } from 'node:fs';
import type { BrainSnapshot } from '@turnstone/shared';
import { checkFile, type ScopeFile } from './files.js';

type Listener = (snapshot: BrainSnapshot) => void;

export class Watcher {
  readonly #listeners = new Set<Listener>();
  readonly #read: () => Promise<BrainSnapshot>;
  readonly #report: (error: unknown) => void;
  readonly #native?: FSWatcher;
  readonly #poll: NodeJS.Timeout;
  #lastDigest: string | undefined;
  #pending = false;
  #running = false;

  constructor(file: ScopeFile, read: () => Promise<BrainSnapshot>, report: (error: unknown) => void) {
    this.#read = read;
    this.#report = report;
    checkFile(file.path);
    try {
      this.#native = fs.watch(file.dir, { persistent: false }, (_, name) => {
        if (name === null || name === file.name) void this.#scan();
      });
      this.#native.on('error', report);
    } catch (error) {
      report(error);
    }
    // Native events can be lost, including when the directory itself is replaced.
    this.#poll = setInterval(() => void this.#scan(), 1000).unref();
  }

  subscribe(listener: Listener, onEmpty: () => void) {
    const subscription: Listener = snapshot => listener(snapshot);
    this.#listeners.add(subscription);
    void this.#scan();
    return () => {
      if (!this.#listeners.delete(subscription) || this.#listeners.size) return;
      this.#native?.close();
      clearInterval(this.#poll);
      onEmpty();
    };
  }

  async #scan() {
    this.#pending = true;
    if (this.#running) return;
    this.#running = true;
    try {
      while (this.#pending && this.#listeners.size) {
        this.#pending = false;
        try {
          await this.#read();
        } catch (error) {
          if (this.#listeners.size) this.#report(error);
        }
      }
    } finally {
      this.#running = false;
    }
  }

  published(hash: string) {
    this.#lastDigest = hash;
  }

  observe(snapshot: BrainSnapshot, external: boolean) {
    const changed = this.#lastDigest === undefined ? external : this.#lastDigest !== snapshot.digest;
    this.#lastDigest = snapshot.digest;
    if (!changed) return;
    for (const listener of [...this.#listeners]) {
      if (!this.#listeners.has(listener)) continue;
      try {
        void Promise.resolve(listener(structuredClone(snapshot))).catch(this.#report);
      } catch (error) {
        this.#report(error);
      }
    }
  }
}
