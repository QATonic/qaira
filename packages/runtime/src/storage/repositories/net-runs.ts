import type { SqliteDatabase } from '../sqlite.js';
import { NetRunRow } from '@qaira/shared';

interface NetRunRowSql {
  run_id: string;
  workflow_id: string;
  test_id: string;
  browser: string;
  tier: string;
  capture_level: string;
  started_at: string;
  is_green: number;
  is_baseline: number;
}

function rowToNetRun(row: NetRunRowSql): NetRunRow {
  return NetRunRow.parse({
    runId: row.run_id,
    workflowId: row.workflow_id,
    testId: row.test_id,
    browser: row.browser,
    tier: row.tier,
    captureLevel: row.capture_level,
    startedAt: row.started_at,
    isGreen: row.is_green === 1,
    isBaseline: row.is_baseline === 1,
  });
}

/** Repository for `net_runs` — one row per (test attempt × browser) xray capture. */
export class NetRunsRepository {
  constructor(private readonly db: SqliteDatabase) {}

  create(input: NetRunRow): NetRunRow {
    const r = NetRunRow.parse(input);
    this.db
      .prepare(
        `INSERT INTO net_runs
          (run_id, workflow_id, test_id, browser, tier, capture_level,
           started_at, is_green, is_baseline)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.runId,
        r.workflowId,
        r.testId,
        r.browser,
        r.tier,
        r.captureLevel,
        r.startedAt,
        r.isGreen ? 1 : 0,
        r.isBaseline ? 1 : 0,
      );
    return r;
  }

  findById(runId: string): NetRunRow | null {
    const row = this.db.prepare('SELECT * FROM net_runs WHERE run_id = ?').get(runId) as
      | NetRunRowSql
      | undefined;
    return row ? rowToNetRun(row) : null;
  }

  listByWorkflow(workflowId: string): NetRunRow[] {
    const rows = this.db
      .prepare('SELECT * FROM net_runs WHERE workflow_id = ? ORDER BY started_at DESC')
      .all(workflowId) as NetRunRowSql[];
    return rows.map(rowToNetRun);
  }

  /**
   * Runs for a test, newest first. Used by baseline selection (last green per
   * test+browser) and volatility learning (compare consecutive green runs).
   */
  listByTest(testId: string, browser?: string): NetRunRow[] {
    const sql =
      browser === undefined
        ? 'SELECT * FROM net_runs WHERE test_id = ? ORDER BY started_at DESC'
        : 'SELECT * FROM net_runs WHERE test_id = ? AND browser = ? ORDER BY started_at DESC';
    const rows = (
      browser === undefined
        ? this.db.prepare(sql).all(testId)
        : this.db.prepare(sql).all(testId, browser)
    ) as NetRunRowSql[];
    return rows.map(rowToNetRun);
  }

  /** Flip green/baseline flags as the run is finalized / a baseline is pinned. */
  update(runId: string, patch: { isGreen?: boolean; isBaseline?: boolean }): NetRunRow | null {
    const fields: string[] = [];
    const params: unknown[] = [];
    if (patch.isGreen !== undefined) {
      fields.push('is_green = ?');
      params.push(patch.isGreen ? 1 : 0);
    }
    if (patch.isBaseline !== undefined) {
      fields.push('is_baseline = ?');
      params.push(patch.isBaseline ? 1 : 0);
    }
    if (fields.length === 0) return this.findById(runId);
    params.push(runId);
    this.db.prepare(`UPDATE net_runs SET ${fields.join(', ')} WHERE run_id = ?`).run(...params);
    return this.findById(runId);
  }

  /** Clear the baseline pin for every run of a (test, browser). */
  clearBaseline(testId: string, browser: string): void {
    this.db
      .prepare('UPDATE net_runs SET is_baseline = 0 WHERE test_id = ? AND browser = ?')
      .run(testId, browser);
  }

  delete(runId: string): void {
    this.db.prepare('DELETE FROM net_runs WHERE run_id = ?').run(runId);
  }
}
