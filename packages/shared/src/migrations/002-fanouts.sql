-- Run under the profile migration's BEGIN IMMEDIATE, with foreign keys on.
CREATE TABLE fanouts (
  parent_run_id TEXT NOT NULL REFERENCES runs(id),
  generation INTEGER NOT NULL CHECK (generation > 0),
  batch_key TEXT NOT NULL,
  expected_count INTEGER NOT NULL CHECK (expected_count BETWEEN 1 AND 8),
  fanout_sealed INTEGER NOT NULL DEFAULT 0 CHECK (fanout_sealed IN (0, 1)),
  joined_at INTEGER,
  parent_attempt INTEGER NOT NULL DEFAULT 0 CHECK (parent_attempt >= 0),
  PRIMARY KEY (parent_run_id, generation),
  UNIQUE (parent_run_id, batch_key),
  CHECK (joined_at IS NULL OR fanout_sealed = 1)
) STRICT;
CREATE UNIQUE INDEX one_open_set ON fanouts(parent_run_id) WHERE joined_at IS NULL;

ALTER TABLE delegations RENAME TO old_edges;
CREATE TABLE delegations (
  parent_run_id TEXT NOT NULL,
  parent_generation INTEGER NOT NULL,
  step_key TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 0 AND 7),
  child_run_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  PRIMARY KEY (parent_run_id, parent_generation, step_key),
  UNIQUE (parent_run_id, parent_generation, ordinal),
  FOREIGN KEY (parent_run_id, parent_generation) REFERENCES fanouts(parent_run_id, generation),
  FOREIGN KEY (child_run_id, parent_run_id) REFERENCES runs(id, parent_run_id)
) STRICT;

INSERT INTO fanouts(parent_run_id,generation,batch_key,expected_count,fanout_sealed,joined_at)
SELECT parent_run_id, row_number() OVER (
  PARTITION BY parent_run_id ORDER BY resolved_at IS NULL, created_at, rowid
), 'legacy:' || child_run_id, 1, 1, resolved_at FROM old_edges;
INSERT INTO delegations
SELECT e.parent_run_id, f.generation, e.step_key, 0, e.child_run_id, e.created_at, e.resolved_at
FROM old_edges e JOIN fanouts f ON f.parent_run_id=e.parent_run_id AND f.batch_key='legacy:' || e.child_run_id
ORDER BY e.rowid;

CREATE TEMP TABLE verify_edges (unchanged INTEGER CHECK (unchanged = 1));
INSERT INTO verify_edges SELECT NOT EXISTS (
  SELECT * FROM old_edges EXCEPT
  SELECT parent_run_id, step_key, child_run_id, created_at, resolved_at FROM delegations
) AND NOT EXISTS (
  SELECT parent_run_id, step_key, child_run_id, created_at, resolved_at FROM delegations
  EXCEPT SELECT * FROM old_edges
);
DROP TABLE verify_edges;
DROP TABLE old_edges;
CREATE INDEX unresolved_set ON delegations(parent_run_id, parent_generation) WHERE resolved_at IS NULL;

CREATE VIEW open_fanouts AS
SELECT f.* FROM fanouts f JOIN runs p ON p.id=f.parent_run_id
WHERE p.status='waiting_for_child' AND f.joined_at IS NULL AND f.fanout_sealed=1
  AND f.expected_count=(SELECT count(*) FROM delegations d
    WHERE d.parent_run_id=f.parent_run_id AND d.parent_generation=f.generation);

CREATE TRIGGER sealed_no_insert BEFORE INSERT ON delegations
WHEN EXISTS (SELECT 1 FROM fanouts WHERE parent_run_id=NEW.parent_run_id
  AND generation=NEW.parent_generation AND fanout_sealed=1)
BEGIN SELECT RAISE(ABORT, 'sealed'); END;
CREATE TRIGGER immutable_edge BEFORE UPDATE OF parent_run_id, parent_generation, step_key,
  ordinal, child_run_id, created_at ON delegations
BEGIN SELECT RAISE(ABORT, 'immutable_edge'); END;
CREATE TRIGGER resolve_once BEFORE UPDATE OF resolved_at ON delegations
WHEN OLD.resolved_at IS NOT NULL OR NEW.resolved_at IS NULL OR NOT EXISTS (
  SELECT 1 FROM runs WHERE id=OLD.child_run_id AND status IN ('succeeded','failed','cancelled'))
BEGIN SELECT RAISE(ABORT, 'invalid_resolution'); END;
CREATE TRIGGER immutable_set BEFORE UPDATE OF parent_run_id, generation, batch_key, expected_count, parent_attempt ON fanouts
BEGIN SELECT RAISE(ABORT, 'immutable_set'); END;
CREATE TRIGGER seal_complete_set BEFORE UPDATE OF fanout_sealed ON fanouts
WHEN OLD.fanout_sealed=1 OR NEW.fanout_sealed<>1 OR NOT (
  SELECT count(*)=NEW.expected_count AND max(ordinal)=NEW.expected_count-1 FROM delegations
  WHERE parent_run_id=NEW.parent_run_id AND parent_generation=NEW.generation)
BEGIN SELECT RAISE(ABORT, 'invalid_seal'); END;
CREATE TRIGGER join_once BEFORE UPDATE OF joined_at ON fanouts
WHEN OLD.joined_at IS NOT NULL OR NEW.joined_at IS NULL
BEGIN SELECT RAISE(ABORT, 'already_joined'); END;
