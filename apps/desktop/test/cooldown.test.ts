import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'vite';
import { beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { database, profile } from '../../../packages/core-runtime/test/fixtures.js';
import { RuntimeStore } from '../../../packages/core-runtime/src/store.js';
import { GitHubPullRequestReader } from '../../../packages/providers/src/github.js';
import { Vault } from '../src/auth.js';

let script: string;
beforeAll(async () => {
  const root = import.meta.dirname;
  const outDir = mkdtempSync(join(root, '.fork-'));
  script = join(outDir, 'worker.mjs');
  await build({
    root, configFile: false, logLevel: 'error', ssr: { external: ['@turnstone/shared'] },
    build: { ssr: join(root, 'cooldown-process.ts'), outDir, emptyOutDir: false,
      rolldownOptions: { output: { entryFileNames: 'worker.mjs' } } },
  });
  return () => rmSync(outDir, { recursive: true, force: true });
}, 20_000);

describe.each(['vault', 'sqlite'])('GitHub deadlines using %s', adapter => {
  it.each(['list', 'detail'])('survives a GET process restart after two 404s and a %s 429', endpoint => {
    const dir = profile();
    const phase = (name: string) => JSON.parse(execFileSync(process.execPath, [script, dir, adapter, endpoint, name], {
      encoding: 'utf8', timeout: 8_000, stdio: ['ignore', 'pipe', 'pipe'],
    }));
    const pending = { items: [1, 3], nextRunAt: 1_180_000, lastSuccessAt: null };
    expect(phase('start')).toEqual({
      ...pending, calls: [0, 1, 2, 3, 4, 0, ...(endpoint === 'list' ? [] : [5])], waits: [120_000],
    });
    expect(phase('early')).toEqual({ ...pending, calls: [], waits: [119_000, 1, 1] });
    expect(phase('expired')).toEqual({
      calls: [0, 5, 6, 2, 4], waits: [], items: [1, 2, 3, 4, 5, 6], nextRunAt: 1_240_000, lastSuccessAt: 1_180_000,
    });
  }, 25_000);

  it('upgrades a wall-only record and keeps independent maxima scoped to the current boot', () => {
    const dir = profile();
    const path = join(dir, 'runtime.sqlite');
    const connection = 'a'.repeat(64);
    const first = 'b'.repeat(64);
    const second = 'c'.repeat(64);
    if (adapter === 'sqlite') {
      new RuntimeStore(path).close();
      const db = database(dir);
      db.exec(`DROP TABLE github_cooldowns;
        CREATE TABLE github_cooldowns (connection TEXT PRIMARY KEY, blocked_until INTEGER NOT NULL) STRICT`);
      db.prepare('INSERT INTO github_cooldowns VALUES (?,?)').run(connection, 500);
    } else {
      writeFileSync(join(dir, 'github-' + connection + '.deadline'), '500');
    }
    const store = new RuntimeStore(path);
    onTestFinished(() => store.close());
    const gate = adapter === 'vault' ? new Vault(dir, {} as never).githubCooldown : store.routines.githubCooldown;
    expect(gate.read(connection)).toBe(500);
    expect(gate.readElapsed(connection, first)).toBe(0);
    gate.extend(connection, 400, { boot: first, until: 200 });
    gate.extend(connection, 600, { boot: first, until: 100 });
    gate.extend(connection, 550);
    expect(gate.read(connection)).toBe(600);
    expect(gate.readElapsed(connection, first)).toBe(200);
    expect(gate.readElapsed(connection, second)).toBe(0);
    gate.extend(connection, 300, { boot: second, until: 50 });
    expect(gate.readElapsed(connection, second)).toBe(50);
    expect(gate.read(connection)).toBe(600);
  });

  it('keeps the wall floor across a rollback and discards a prior boot’s elapsed clock', async () => {
    const dir = profile();
    const store = new RuntimeStore(join(dir, 'runtime.sqlite'));
    onTestFinished(() => store.close());
    const cooldown = adapter === 'vault' ? new Vault(dir, {} as never).githubCooldown : store.routines.githubCooldown;
    let requests = 0;
    const read = (now: number, elapsed: number, bootId: string) => new GitHubPullRequestReader({
      now: () => now, elapsed: () => elapsed, bootId, cooldown, token: async () => 'synthetic',
      async fetch() {
        return ++requests === 1 ? new Response(null, { status: 429, headers: { 'retry-after': '1' } }) : Response.json([]);
      },
    }).listOpen('example/repo', new AbortController().signal).next();
    await expect(read(10_000, 300_000, 'first')).rejects.toMatchObject({ retryAfterMs: 1000 });
    await expect(read(9_000, 301_000, 'first')).rejects.toMatchObject({ retryAfterMs: 2000, blockedUntil: 11_000 });
    await expect(read(10_999, 100, 'second')).rejects.toMatchObject({ retryAfterMs: 1 });
    expect(requests).toBe(1);
    await expect(read(11_000, 101, 'second')).resolves.toMatchObject({ done: true });
    expect(requests).toBe(2);
  });
});
