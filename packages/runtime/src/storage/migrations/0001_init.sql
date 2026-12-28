-- Initial schema for Qaira v0.1.
-- Source of truth: docs/internal/QAIRA_DataSchemas.md §3.
-- Forward-only; no down-migrations in v0.x.

PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- ── workflows ──────────────────────────────────────────────────────
CREATE TABLE workflows (
  id              TEXT PRIMARY KEY,                    -- ULID
  command         TEXT NOT NULL,
  args_json       TEXT NOT NULL,                       -- JSON
  state           TEXT NOT NULL,
  mode            TEXT NOT NULL CHECK (mode IN ('LITE','FULL','TRUST')),
  status          TEXT NOT NULL CHECK (status IN ('running','blocked','succeeded','failed','cancelled')),
  blocked_reason  TEXT,
  cost_tokens     INTEGER NOT NULL DEFAULT 0,
  cost_usd_cents  INTEGER NOT NULL DEFAULT 0,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  finished_at     TEXT
);

CREATE INDEX idx_workflows_state      ON workflows(state);
CREATE INDEX idx_workflows_status     ON workflows(status);
CREATE INDEX idx_workflows_created_at ON workflows(created_at);

-- ── audit_log (append-only, hash-chained) ──────────────────────────
CREATE TABLE audit_log (
  id               TEXT PRIMARY KEY,                   -- ULID
  workflow_id      TEXT NOT NULL,
  phase            TEXT NOT NULL,
  skill_id         TEXT,
  event            TEXT NOT NULL,
  payload_json     TEXT NOT NULL,
  model_call_json  TEXT,
  prev_hash        TEXT NOT NULL,
  hash             TEXT NOT NULL,
  timestamp        TEXT NOT NULL,
  actor            TEXT NOT NULL CHECK (actor IN ('agent','human','system')),
  actor_id         TEXT,
  FOREIGN KEY (workflow_id) REFERENCES workflows(id)
);

CREATE INDEX idx_audit_workflow  ON audit_log(workflow_id);
CREATE INDEX idx_audit_event     ON audit_log(event);
CREATE INDEX idx_audit_timestamp ON audit_log(timestamp);

-- Block UPDATE / DELETE on audit_log via triggers (defense in depth)
CREATE TRIGGER audit_log_no_update
  BEFORE UPDATE ON audit_log
  BEGIN
    SELECT RAISE(ABORT, 'audit_log is append-only');
  END;

CREATE TRIGGER audit_log_no_delete
  BEFORE DELETE ON audit_log
  BEGIN
    SELECT RAISE(ABORT, 'audit_log is append-only');
  END;

-- ── artifacts ──────────────────────────────────────────────────────
CREATE TABLE artifacts (
  id            TEXT PRIMARY KEY,
  workflow_id   TEXT NOT NULL,
  skill_id      TEXT NOT NULL,
  type          TEXT NOT NULL,
  path          TEXT NOT NULL,
  content_hash  TEXT NOT NULL,
  confidence    REAL NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  created_at    TEXT NOT NULL,
  FOREIGN KEY (workflow_id) REFERENCES workflows(id)
);

CREATE INDEX idx_artifacts_workflow ON artifacts(workflow_id);
CREATE INDEX idx_artifacts_type     ON artifacts(type);

-- ── runs ───────────────────────────────────────────────────────────
CREATE TABLE runs (
  id              TEXT PRIMARY KEY,
  workflow_id     TEXT NOT NULL,
  test_pattern    TEXT,
  status          TEXT NOT NULL,
  passed_count    INTEGER NOT NULL DEFAULT 0,
  failed_count    INTEGER NOT NULL DEFAULT 0,
  flaky_count     INTEGER NOT NULL DEFAULT 0,
  skipped_count   INTEGER NOT NULL DEFAULT 0,
  duration_ms     INTEGER NOT NULL DEFAULT 0,
  artifacts_path  TEXT,
  started_at      TEXT NOT NULL,
  finished_at     TEXT,
  FOREIGN KEY (workflow_id) REFERENCES workflows(id)
);

-- ── test_results (per-test rows within a run) ─────────────────────
CREATE TABLE test_results (
  id                   TEXT PRIMARY KEY,
  run_id               TEXT NOT NULL,
  test_name            TEXT NOT NULL,
  test_file            TEXT NOT NULL,
  status               TEXT NOT NULL,
  duration_ms          INTEGER NOT NULL,
  error_message        TEXT,
  classification_json  TEXT,                            -- output of classify.result
  FOREIGN KEY (run_id) REFERENCES runs(id)
);

CREATE INDEX idx_test_results_run    ON test_results(run_id);
CREATE INDEX idx_test_results_status ON test_results(status);

-- ── gates ──────────────────────────────────────────────────────────
CREATE TABLE gates (
  id                 TEXT PRIMARY KEY,
  workflow_id        TEXT NOT NULL,
  skill_id           TEXT NOT NULL,
  gate_type          TEXT NOT NULL,
  risk_level         TEXT NOT NULL,
  confidence         REAL NOT NULL,
  required_action    TEXT NOT NULL,
  status             TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','expired')),
  payload_json       TEXT NOT NULL,
  resolved_by        TEXT,
  resolution_reason  TEXT,
  created_at         TEXT NOT NULL,
  resolved_at        TEXT
);

CREATE INDEX idx_gates_workflow ON gates(workflow_id);
CREATE INDEX idx_gates_status   ON gates(status);

-- ── mcp_servers ────────────────────────────────────────────────────
CREATE TABLE mcp_servers (
  name          TEXT PRIMARY KEY,
  type          TEXT NOT NULL CHECK (type IN ('stdio','http','sse')),
  command       TEXT,
  url           TEXT,
  args_json     TEXT,                                   -- JSON array
  env_json      TEXT,                                   -- JSON object
  enabled       INTEGER NOT NULL DEFAULT 1,             -- 0 or 1
  installed_at  TEXT NOT NULL
);

-- ── visual_baselines ──────────────────────────────────────────────
CREATE TABLE visual_baselines (
  id            TEXT PRIMARY KEY,
  snapshot_id   TEXT NOT NULL,
  name          TEXT NOT NULL,
  route         TEXT NOT NULL,
  state         TEXT,
  viewport      TEXT NOT NULL,
  image_path    TEXT NOT NULL,
  approved_at   TEXT NOT NULL,
  approved_by   TEXT,
  workflow_id   TEXT NOT NULL,
  FOREIGN KEY (workflow_id) REFERENCES workflows(id)
);

CREATE INDEX idx_baselines_name ON visual_baselines(name, viewport);

-- ── visual_diffs (pending review) ─────────────────────────────────
CREATE TABLE visual_diffs (
  id                   TEXT PRIMARY KEY,
  workflow_id          TEXT NOT NULL,
  baseline_id          TEXT NOT NULL,
  current_image_path   TEXT NOT NULL,
  diff_image_path      TEXT NOT NULL,
  pixels_changed       INTEGER NOT NULL,
  percentage_changed   REAL NOT NULL,
  classification_json  TEXT,
  status               TEXT NOT NULL CHECK (status IN ('pending','approved','rejected','auto_resolved')),
  created_at           TEXT NOT NULL,
  resolved_at          TEXT,
  FOREIGN KEY (workflow_id) REFERENCES workflows(id),
  FOREIGN KEY (baseline_id) REFERENCES visual_baselines(id)
);

-- ── config (key-value) ────────────────────────────────────────────
CREATE TABLE config (
  key         TEXT PRIMARY KEY,
  value_json  TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
