import fs, { type FSWatcher } from 'node:fs';
import { watch, type FSWatcher as DirectoryWatcher } from 'chokidar';
import type { BrainSnapshot } from '@turnstone/shared';
import { checkFile, type ScopeFile } from './files.js';

type Listener = (snapshot: BrainSnapshot) => void;

export class Watcher {
  readonly #listeners = new Set<Listener>();
  readonly #read: () => Promise<BrainSnapshot>;
  readonly #report: (error: unknown) => void;
  readonly #native?: FSWatcher;
  readonly #directory?: DirectoryWatcher;
  readonly #poll: NodeJS.Timeout;
  #lastDigest: string | undefined;
  #pending = false;
  #running = false;

  constructor(file: ScopeFile, read: () => Promise<BrainSnapshot>, report: (error: unknown) => void) {
    this.#read = read;
    this.#report = report;
    checkFile(file.path);
    try {
      // Cover the gap between synchronous subscription and chokidar's initial scan.
      this.#native = fs.watch(file.dir, { persistent: false }, (_, name) => {
        if (name === null || name === file.name) void this.#scan();
      });
      this.#native.on('error', report);
      this.#directory = watch(file.dir, {
        persistent: false, depth: 0, ignoreInitial: true, followSymlinks: false,
        ignored: path => path !== file.dir && path !== file.path,
      }).on('error', report).once('ready', () => {
        this.#native?.close();
        void this.#scan();
      }).on('all', (_, path) => {
        if (path === file.path) void this.#scan();
      }).on('raw', (_, name) => {
        // Normalized change events can coalesce edits with identical size/mtime.
        if (name === file.name || name === file.path) void this.#scan();
      });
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
      void this.#directory?.close().catch(this.#report);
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
