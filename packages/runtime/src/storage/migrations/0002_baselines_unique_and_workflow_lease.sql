-- 0002 — enforce one baseline per (name, viewport).
--
-- The original schema had only a plain INDEX on (name, viewport), so the
-- capture `--update` path (which INSERTs rather than upserts) could create
-- duplicate baselines for the same name+viewport. findByNameViewport() then
-- returned an arbitrary row, so a check could silently diff against a stale
-- baseline. This migration removes existing duplicates (keeping the most
-- recently approved row per name+viewport) and replaces the plain index with
-- a UNIQUE one so duplicates can never be inserted again.

-- 1. Delete older duplicate rows, keeping the one with the newest
--    approved_at per (name, viewport). Ties broken by id (rowid is not
--    used since the PK is a TEXT ULID, which is itself time-ordered).
DELETE FROM visual_baselines
WHERE id NOT IN (
  SELECT keep_id FROM (
    SELECT id AS keep_id
    FROM visual_baselines b
    WHERE NOT EXISTS (
      SELECT 1 FROM visual_baselines other
      WHERE other.name = b.name
        AND other.viewport = b.viewport
        AND (
          other.approved_at > b.approved_at
          OR (other.approved_at = b.approved_at AND other.id > b.id)
        )
    )
  )
);

-- 2. Replace the non-unique index with a UNIQUE one.
DROP INDEX IF EXISTS idx_baselines_name;
CREATE UNIQUE INDEX idx_baselines_name_viewport_unique
  ON visual_baselines(name, viewport);

-- 3. Execution lease columns on workflows.
--    A non-terminal workflow can currently be resumed (or double-run)
--    concurrently — re-executing side effects (test runs, file writes,
--    defect filing). These columns let the orchestrator claim an
--    exclusive, time-bounded lease via an atomic conditional UPDATE so a
--    second runner is refused while the first is live. NULL = unleased.
ALTER TABLE workflows ADD COLUMN lease_owner TEXT;
ALTER TABLE workflows ADD COLUMN lease_expires_at TEXT;

-- 4. Persist the failing test's error STACK, not just its message.
--    The Playwright report parser already extracts the stack, but the
--    adapter dropped it — so classify.result (whose prompt relies on
--    stack-trace cues to tell a broken locator from an environmental
--    failure) never saw it. Add the column so it's stored and forwarded.
ALTER TABLE test_results ADD COLUMN error_stack TEXT;
