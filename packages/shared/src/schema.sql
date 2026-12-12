PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;
PRAGMA recursive_triggers = ON;
PRAGMA busy_timeout = 5000;

BEGIN IMMEDIATE;

CREATE TABLE IF NOT EXISTS bots (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  instructions TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('openai', 'chatgpt', 'mock')),
  model TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS threads (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES bots(id),
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  bot_id TEXT NOT NULL REFERENCES bots(id),
  parent_run_id TEXT CHECK (parent_run_id <> id),
  prompt TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN
    ('queued', 'running', 'waiting_for_child', 'succeeded', 'failed', 'cancelled')),
  attempt INTEGER NOT NULL DEFAULT 0 CHECK (attempt >= 0),
  available_at INTEGER NOT NULL,
  result TEXT,
  error_code TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (id, thread_id),
  UNIQUE (id, parent_run_id),
  UNIQUE (id, attempt),
  FOREIGN KEY (parent_run_id, thread_id) REFERENCES runs(id, thread_id)
) STRICT;
CREATE INDEX IF NOT EXISTS ready_runs ON runs(status, available_at);
CREATE INDEX IF NOT EXISTS thread_runs ON runs(thread_id, created_at);

CREATE TABLE IF NOT EXISTS delegations (
  parent_run_id TEXT NOT NULL REFERENCES runs(id),
  step_key TEXT NOT NULL,
  child_run_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  PRIMARY KEY (parent_run_id, step_key),
  FOREIGN KEY (child_run_id, parent_run_id) REFERENCES runs(id, parent_run_id)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS one_active_child ON delegations(parent_run_id)
  WHERE resolved_at IS NULL;

CREATE TABLE IF NOT EXISTS leases (
  run_id TEXT PRIMARY KEY,
  owner TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  heartbeat_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > heartbeat_at),
  FOREIGN KEY (run_id, attempt) REFERENCES runs(id, attempt)
) STRICT;
CREATE INDEX IF NOT EXISTS lease_expiry ON leases(expires_at);

-- Additive v1 extension: existing leases have no process evidence.
CREATE TABLE IF NOT EXISTS lease_processes (
  run_id TEXT PRIMARY KEY REFERENCES leases(run_id) ON DELETE CASCADE,
  generation TEXT NOT NULL,
  pid INTEGER NOT NULL CHECK (pid > 0),
  isolated INTEGER NOT NULL CHECK (isolated IN (0, 1))
) STRICT;

CREATE TABLE IF NOT EXISTS crash_recoveries (
  run_id TEXT NOT NULL REFERENCES runs(id),
  generation TEXT NOT NULL,
  owner TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK (attempt > 0),
  recovered_at INTEGER NOT NULL,
  shared_exit INTEGER NOT NULL CHECK (shared_exit IN (0, 1)),
  manual_resume_eligible INTEGER NOT NULL CHECK (manual_resume_eligible IN (0, 1)),
  PRIMARY KEY (run_id, generation, attempt)
) STRICT;
CREATE INDEX IF NOT EXISTS recovery_window ON crash_recoveries(run_id, recovered_at);
CREATE INDEX IF NOT EXISTS recovery_generation ON crash_recoveries(generation);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response TEXT NOT NULL CHECK (json_valid(response)),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (scope, key)
) STRICT;

CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (run_id, role),
  FOREIGN KEY (run_id, thread_id) REFERENCES runs(id, thread_id)
) STRICT;
CREATE INDEX IF NOT EXISTS thread_messages ON messages(thread_id, created_at);

CREATE TRIGGER IF NOT EXISTS root_messages_only BEFORE INSERT ON messages
WHEN EXISTS (SELECT 1 FROM runs WHERE id = NEW.run_id AND parent_run_id IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'child results are internal'); END;

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  run_id TEXT,
  type TEXT NOT NULL CHECK (type IN (
    'thread.created', 'run.status', 'run.delta', 'delegation.created',
    'delegation.resolved', 'message.created'
  )),
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  created_at INTEGER NOT NULL,
  CHECK ((type = 'thread.created') = (run_id IS NULL)),
  FOREIGN KEY (run_id, thread_id) REFERENCES runs(id, thread_id)
) STRICT;
CREATE INDEX IF NOT EXISTS event_replay ON events(thread_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS one_message_event ON events(run_id, json_extract(payload, '$.message.role'))
  WHERE type = 'message.created';
CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events
BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events
BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TABLE IF NOT EXISTS routines (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  child_bot_id TEXT NOT NULL REFERENCES bots(id),
  repository TEXT NOT NULL,
  interval_ms INTEGER NOT NULL CHECK (interval_ms >= 60000),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  next_run_at INTEGER NOT NULL,
  last_success_at INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS due_routines ON routines(enabled, next_run_at);

CREATE TABLE IF NOT EXISTS routine_items (
  routine_id TEXT NOT NULL REFERENCES routines(id),
  pr_number INTEGER NOT NULL CHECK (pr_number > 0),
  run_id TEXT NOT NULL UNIQUE REFERENCES runs(id),
  PRIMARY KEY (routine_id, pr_number)
) STRICT;

PRAGMA user_version = 1;
COMMIT;
