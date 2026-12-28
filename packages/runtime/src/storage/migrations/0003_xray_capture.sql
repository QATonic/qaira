-- 0003 — xray network capture (v0.4).
-- Source of truth: docs/internal/qaira-v0.4-xray-spec.md §7.
-- Forward-only; no down-migrations in v0.x.
--
-- These tables hold the per-test network capture that `qaira run --xray` /
-- `qaira explore` produce: one net_runs row per (test attempt, browser), one
-- net_requests row per captured request (attributed to a step by the
-- CausalityEngine and normalized into a stable identity key), content-addressed
-- bodies in net_bodies (gzip, deduped by hash), and learned per-field volatility
-- in net_volatility. WAL is already enabled (0001_init.sql) so the parallel
-- Playwright workers can each append safely.

-- ── net_runs (one per test attempt × browser) ─────────────────────────
CREATE TABLE net_runs (
  run_id         TEXT PRIMARY KEY,                  -- ULID
  workflow_id    TEXT NOT NULL,
  test_id        TEXT NOT NULL,                     -- stable per (file, title)
  browser        TEXT NOT NULL,                     -- chromium|firefox|webkit
  tier           TEXT NOT NULL CHECK (tier IN ('A','B')),
  capture_level  TEXT NOT NULL,                     -- headers|summary|full
  started_at     TEXT NOT NULL,
  is_green       INTEGER NOT NULL DEFAULT 0,        -- 0/1 — test passed
  is_baseline    INTEGER NOT NULL DEFAULT 0,        -- 0/1 — pinned baseline
  FOREIGN KEY (workflow_id) REFERENCES workflows(id)
);

CREATE INDEX idx_netruns_workflow ON net_runs(workflow_id);
CREATE INDEX idx_netruns_test     ON net_runs(test_id, browser);

-- ── net_requests (one per captured request) ───────────────────────────
CREATE TABLE net_requests (
  id              TEXT PRIMARY KEY,                 -- ULID
  run_id          TEXT NOT NULL REFERENCES net_runs(run_id),
  step_id         TEXT,                             -- NULL => setup/background
  attribution     TEXT NOT NULL,                    -- initiator|temporal|temporal_ambiguous|background
  target_type     TEXT NOT NULL,                    -- page|iframe|service_worker
  method          TEXT NOT NULL,
  url_raw         TEXT NOT NULL,
  url_template    TEXT NOT NULL,
  gql_operation   TEXT,
  identity_key    TEXT NOT NULL,                    -- method|host|url_template|gql_operation
  status          INTEGER,
  error_text      TEXT,                             -- net::ERR_*, CORS, etc.
  mime            TEXT,
  req_hash        TEXT,
  resp_hash       TEXT,
  shape_hash      TEXT,
  req_body_ref    TEXT,                             -- net_bodies.hash, nullable
  resp_body_ref   TEXT,                             -- net_bodies.hash, nullable
  body_status     TEXT,                             -- stored|evicted|truncated|streaming|skipped
  redirects_json  TEXT,
  timings_json    TEXT,                             -- dns/connect/ttfb/total (ms)
  initiator_json  TEXT,                             -- trimmed stack (top 5 frames)
  wall_start      TEXT NOT NULL
);

CREATE INDEX idx_netreq_identity ON net_requests(identity_key, run_id);
CREATE INDEX idx_netreq_run_step ON net_requests(run_id, step_id);

-- ── net_bodies (content-addressed, deduped, gzip-compressed) ──────────
CREATE TABLE net_bodies (
  hash        TEXT PRIMARY KEY,                     -- sha256 of canonical form
  compressed  BLOB NOT NULL,                        -- node:zlib gzip
  size_raw    INTEGER NOT NULL
);

-- ── net_volatility (learned per-field volatility) ─────────────────────
CREATE TABLE net_volatility (
  test_id       TEXT NOT NULL,
  identity_key  TEXT NOT NULL,
  json_path     TEXT NOT NULL,                      -- '' => presence-level volatility
  kind          TEXT NOT NULL CHECK (kind IN ('value','presence')),
  learned_at    TEXT NOT NULL,
  PRIMARY KEY (test_id, identity_key, json_path)
);
