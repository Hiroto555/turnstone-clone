import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { RunStatusSchema, sse } from '../src/index.js';

const schema = readFileSync(new URL('../src/schema.sql', import.meta.url), 'utf8');
let dir: string;
let db: DatabaseSync;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'turnstone-'));
  db = new DatabaseSync(join(dir, 'state.sqlite'));
  db.exec(schema);
  db.exec(`
    INSERT INTO bots VALUES ('b', 'Bot', '', 'mock', 'test', 0);
    INSERT INTO threads VALUES ('t', 'b', 0);
    INSERT INTO runs (id, thread_id, bot_id, prompt, status, available_at, created_at, updated_at)
      VALUES ('p', 't', 'b', 'test', 'queued', 0, 0, 0);
  `);
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true });
});

it('initializes WAL and matches the shared status vocabulary', () => {
  db.exec(schema);
  expect(db.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' });
  const set = db.prepare("UPDATE runs SET status = ? WHERE id = 'p'");
  for (const state of RunStatusSchema.options) expect(set.run(state).changes).toBe(1);
  expect(() => set.run('unknown')).toThrow(/CHECK/);
  expect(() => db.exec("INSERT INTO leases VALUES ('p','worker',1,0,100)")).toThrow(/FOREIGN KEY/);
});

it('links one child per step and allows only one final root delivery', () => {
  db.exec(`
    INSERT INTO runs (id, thread_id, bot_id, parent_run_id, prompt, status, available_at, created_at, updated_at)
      VALUES ('c', 't', 'b', 'p', 'work', 'queued', 0, 0, 0);
    INSERT INTO delegations VALUES ('p', 'review', 'c', 0, NULL);
    INSERT INTO messages VALUES ('m', 't', 'p', 'assistant', 'ok', 1);
  `);
  expect(() => db.exec("INSERT INTO delegations VALUES ('p','review','c',1,NULL)")).toThrow(/UNIQUE/);
  expect(() => db.exec("INSERT INTO messages VALUES ('n','t','p','assistant','again',2)")).toThrow(/UNIQUE/);
  expect(() => db.exec("INSERT INTO messages VALUES ('n','t','c','assistant','child',2)")).toThrow(/internal/);
});

it('stores immutable events and replays strictly after the cursor', () => {
  const append = db.prepare(`
    INSERT INTO events (thread_id,run_id,type,payload,created_at)
    VALUES ('t','p','run.status',?,0)
  `);
  for (const status of ['queued', 'running']) {
    append.run(JSON.stringify({ status, errorCode: null }));
  }
  const rows = db.prepare('SELECT id FROM events WHERE thread_id = ? AND id > ? ORDER BY id')
    .all('t', sse.cursor.parse('1'));
  expect(rows).toEqual([{ id: 2 }]);
  expect(() => db.exec('DELETE FROM events')).toThrow(/append-only/);
  expect(() => db.exec('UPDATE events SET created_at = 2')).toThrow(/append-only/);
});

it('deduplicates retries and recurring PRs independently', () => {
  const save = db.prepare('INSERT INTO idempotency_keys VALUES (?, ?, ?, ?, 0)');
  save.run('startRun', 'key', 'a'.repeat(64), '{}');
  expect(() => save.run('startRun', 'key', 'b'.repeat(64), '{}')).toThrow(/UNIQUE/);
  db.exec(`
    INSERT INTO routines VALUES ('r','t','b','owner/repo',60000,1,0,NULL);
    INSERT INTO routine_items VALUES ('r',1,'p');
  `);
  expect(() => db.exec("INSERT INTO routine_items VALUES ('r',1,'p')")).toThrow(/UNIQUE/);
});
