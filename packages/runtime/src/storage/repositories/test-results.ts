import type { SqliteDatabase } from '../sqlite.js';
import { TestResultRow, type TestResultStatus } from '@qaira/shared';

interface TestResultRowSql {
  id: string;
  run_id: string;
  test_name: string;
  test_file: string;
  status: string;
  duration_ms: number;
  error_message: string | null;
  error_stack: string | null;
  classification_json: string | null;
}

function rowToTestResult(row: TestResultRowSql): TestResultRow {
  return TestResultRow.parse({
    id: row.id,
    runId: row.run_id,
    testName: row.test_name,
    testFile: row.test_file,
    status: row.status,
    durationMs: row.duration_ms,
    errorMessage: row.error_message,
    errorStack: row.error_stack ?? null,
    classification: row.classification_json ? JSON.parse(row.classification_json) : null,
  });
}

export class TestResultsRepository {
  constructor(private readonly db: SqliteDatabase) {}

  create(input: TestResultRow): TestResultRow {
    const t = TestResultRow.parse(input);
    this.db
      .prepare(
        `INSERT INTO test_results
          (id, run_id, test_name, test_file, status, duration_ms,
           error_message, error_stack, classification_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        t.id,
        t.runId,
        t.testName,
        t.testFile,
        t.status,
        t.durationMs,
        t.errorMessage,
        t.errorStack,
        t.classification === null ? null : JSON.stringify(t.classification),
      );
    return t;
  }

  findById(id: string): TestResultRow | null {
    const row = this.db.prepare('SELECT * FROM test_results WHERE id = ?').get(id) as
      | TestResultRowSql
      | undefined;
    return row ? rowToTestResult(row) : null;
  }

  listByRun(runId: string, status?: TestResultStatus): TestResultRow[] {
    const sql = status
      ? 'SELECT * FROM test_results WHERE run_id = ? AND status = ? ORDER BY id'
      : 'SELECT * FROM test_results WHERE run_id = ? ORDER BY id';
    const params = status ? [runId, status] : [runId];
    const rows = this.db.prepare(sql).all(...params) as TestResultRowSql[];
    return rows.map(rowToTestResult);
  }

  /** Attach a classification result (output of classify.result skill). */
  setClassification(id: string, classification: unknown): TestResultRow | null {
    this.db
      .prepare('UPDATE test_results SET classification_json = ? WHERE id = ?')
      .run(JSON.stringify(classification), id);
    return this.findById(id);
  }

  /**
   * Find the most recent failed test_results row for a given test
   * file. Used by `qaira fix` (W5-T3) to identify the target test
   * when the user passes a path. Joins through `runs` on started_at
   * so the lookup respects run-time order rather than test_results.id
   * (which is per-row ULID and could interleave across runs).
   */
  mostRecentFailedForFile(testFile: string): TestResultRow | null {
    const row = this.db
      .prepare(
        `SELECT tr.* FROM test_results tr
         JOIN runs r ON r.id = tr.run_id
         WHERE tr.test_file = ? AND tr.status = 'failed'
         ORDER BY r.started_at DESC, tr.id DESC
         LIMIT 1`,
      )
      .get(testFile) as TestResultRowSql | undefined;
    return row ? rowToTestResult(row) : null;
  }

  /**
   * The last `limit` runs of a given test_name (most recent first),
   * optionally excluding one run id (the current one). Joins through
   * `runs` on started_at so the order reflects real run time. Feeds
   * classify.result's flaky-detection (a test that flips pass/fail across
   * runs is flaky, not a real failure).
   */
  historyForTestName(
    testName: string,
    opts: { excludeRunId?: string; limit?: number; baseUrl?: string } = {},
  ): Array<{ runId: string; status: string; timestamp: string }> {
    const limit = opts.limit ?? 10;
    const where = ['tr.test_name = ?'];
    const params: unknown[] = [testName];
    if (opts.excludeRunId !== undefined) {
      where.push('tr.run_id != ?');
      params.push(opts.excludeRunId);
    }
    // Only runs against the same app: passes on another environment made a
    // failing test look flaky (live test). Runs that recorded no base URL stay.
    if (opts.baseUrl !== undefined) {
      where.push(
        "(json_extract(w.args_json, '$.baseUrl') IS NULL OR json_extract(w.args_json, '$.baseUrl') = ?)",
      );
      params.push(opts.baseUrl);
    }
    const rows = this.db
      .prepare(
        `SELECT tr.run_id AS runId, tr.status AS status, r.started_at AS timestamp
           FROM test_results tr
           JOIN runs r ON r.id = tr.run_id
           LEFT JOIN workflows w ON w.id = r.workflow_id
          WHERE ${where.join(' AND ')}
          ORDER BY r.started_at DESC, tr.id DESC
          LIMIT ?`,
      )
      .all(...params, limit) as Array<{ runId: string; status: string; timestamp: string }>;
    return rows;
  }

  /**
   * Like mostRecentFailedForFile, but additionally restrict to rows whose
   * test_name contains `scenarioId` (scenario ids are embedded in test
   * names, e.g. "S1: logs in"). Used by `qaira fix --scenario <id>`.
   */
  mostRecentFailedForFileScenario(testFile: string, scenarioId: string): TestResultRow | null {
    const row = this.db
      .prepare(
        `SELECT tr.* FROM test_results tr
         JOIN runs r ON r.id = tr.run_id
         WHERE tr.test_file = ? AND tr.status = 'failed' AND tr.test_name LIKE ?
         ORDER BY r.started_at DESC, tr.id DESC
         LIMIT 1`,
      )
      .get(testFile, `%${scenarioId}%`) as TestResultRowSql | undefined;
    return row ? rowToTestResult(row) : null;
  }

  /**
   * Find the most recent failed test_results row across all files.
   * Used by `qaira fix --last-failure`.
   */
  mostRecentFailed(): TestResultRow | null {
    const row = this.db
      .prepare(
        `SELECT tr.* FROM test_results tr
         JOIN runs r ON r.id = tr.run_id
         WHERE tr.status = 'failed'
         ORDER BY r.started_at DESC, tr.id DESC
         LIMIT 1`,
      )
      .get() as TestResultRowSql | undefined;
    return row ? rowToTestResult(row) : null;
  }
}
