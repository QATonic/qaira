-- 0004 — unified review records (v0.6).
-- Source of truth: docs/internal/QAIRA_DataSchemas.md "Review records".
-- Forward-only; no down-migrations in v0.x.
--
-- One row per reviewable proposal: a workflow gate, a queued locator heal, or a
-- visual diff. The row stores the exact proposal the reviewer saw and its
-- SHA-256; a decision is bound to that hash. When the proposal changes, the
-- row is marked superseded (an approval no longer applies) and a new pending
-- row is opened. Decided rows are immutable apart from that marker, and every
-- decision is also appended to the hash-chained audit log (`review.decided`).

CREATE TABLE review_records (
  id               TEXT PRIMARY KEY,                 -- ULID
  workflow_id      TEXT NOT NULL,
  kind             TEXT NOT NULL CHECK (kind IN ('gate','heal','visual')),
  subject_id       TEXT NOT NULL,                    -- gates.id | fix workflow id | visual_diffs.id
  summary          TEXT NOT NULL,
  proposal_json    TEXT NOT NULL,
  proposal_hash    TEXT NOT NULL,                    -- sha256 of canonical proposal_json
  status           TEXT NOT NULL CHECK (status IN ('pending','approved','rejected')),
  decided_by       TEXT,
  reason           TEXT,
  decided_at       TEXT,
  signature        TEXT,                             -- base64 Ed25519 over the decision
  signature_key_id TEXT,
  superseded_at    TEXT,                             -- set when the proposal changed
  created_at       TEXT NOT NULL,
  FOREIGN KEY (workflow_id) REFERENCES workflows(id)
);

CREATE INDEX idx_review_records_status   ON review_records(status);
CREATE INDEX idx_review_records_subject  ON review_records(kind, subject_id);
CREATE INDEX idx_review_records_workflow ON review_records(workflow_id);

-- A decision is final: after it, only superseded_at may be set (once).
CREATE TRIGGER review_records_decided_immutable
  BEFORE UPDATE ON review_records
  WHEN OLD.status <> 'pending' AND NOT (
    OLD.superseded_at IS NULL AND NEW.superseded_at IS NOT NULL AND
    NEW.id = OLD.id AND NEW.workflow_id = OLD.workflow_id AND NEW.kind = OLD.kind AND
    NEW.subject_id = OLD.subject_id AND NEW.summary = OLD.summary AND
    NEW.proposal_json = OLD.proposal_json AND NEW.proposal_hash = OLD.proposal_hash AND
    NEW.status = OLD.status AND NEW.decided_by IS OLD.decided_by AND
    NEW.reason IS OLD.reason AND NEW.decided_at IS OLD.decided_at AND
    NEW.signature IS OLD.signature AND NEW.signature_key_id IS OLD.signature_key_id AND
    NEW.created_at = OLD.created_at
  )
  BEGIN
    SELECT RAISE(ABORT, 'review record already decided');
  END;

CREATE TRIGGER review_records_no_delete
  BEFORE DELETE ON review_records
  BEGIN
    SELECT RAISE(ABORT, 'review records are kept');
  END;
