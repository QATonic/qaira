import type { SqliteDatabase } from '../sqlite.js';
import { RunRow, type RunStatus } from '@qaira/shared';

interface RunRowSql {
  id: string;
  workflow_id: string;
  test_pattern: string | null;
  status: string;
  passed_count: number;
  failed_count: number;
  flaky_count: number;
  skipped_count: number;
  duration_ms: number;
  artifacts_path: string | null;
  started_at: string;
  finished_at: string | null;
}

function rowToRun(row: RunRowSql): RunRow {
  return RunRow.parse({
    id: row.id,
    workflowId: row.workflow_id,
    testPattern: row.test_pattern,
    status: row.status,
    passedCount: row.passed_count,
    failedCount: row.failed_count,
    flakyCount: row.flaky_count,
    skippedCount: row.skipped_count,
    durationMs: row.duration_ms,
    artifactsPath: row.artifacts_path,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  });
}

export class RunsRepository {
  constructor(private readonly db: SqliteDatabase) {}

  create(input: RunRow): RunRow {
    const r = RunRow.parse(input);
    this.db
      .prepare(
        `INSERT INTO runs
          (id, workflow_id, test_pattern, status, passed_count, failed_count,
           flaky_count, skipped_count, duration_ms, artifacts_path,
           started_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.id,
        r.workflowId,
        r.testPattern,
        r.status,
        r.passedCount,
        r.failedCount,
        r.flakyCount,
        r.skippedCount,
        r.durationMs,
        r.artifactsPath,
        r.startedAt,
        r.finishedAt,
      );
    return r;
  }

  findById(id: string): RunRow | null {
    const row = this.db.prepare('SELECT * FROM runs WHERE id = ?').get(id) as RunRowSql | undefined;
    return row ? rowToRun(row) : null;
  }

  listByWorkflow(workflowId: string): RunRow[] {
    const rows = this.db
      .prepare('SELECT * FROM runs WHERE workflow_id = ? ORDER BY started_at DESC')
      .all(workflowId) as RunRowSql[];
    return rows.map(rowToRun);
  }

  /** The most recent runs across all workflows, newest first. */
  listRecent(limit: number): RunRow[] {
    const rows = this.db
      .prepare('SELECT * FROM runs ORDER BY started_at DESC LIMIT ?')
      .all(limit) as RunRowSql[];
    return rows.map(rowToRun);
  }

  /** Update progress / final counts as the run completes. */
  update(
    id: string,
    patch: {
      status?: RunStatus;
      passedCount?: number;
      failedCount?: number;
      flakyCount?: number;
      skippedCount?: number;
      durationMs?: number;
      finishedAt?: string | null;
    },
  ): RunRow | null {
    const fields: string[] = [];
    const params: unknown[] = [];
    if (patch.status !== undefined) {
      fields.push('status = ?');
      params.push(patch.status);
    }
    if (patch.passedCount !== undefined) {
      fields.push('passed_count = ?');
      params.push(patch.passedCount);
    }
    if (patch.failedCount !== undefined) {
      fields.push('failed_count = ?');
      params.push(patch.failedCount);
    }
    if (patch.flakyCount !== undefined) {
      fields.push('flaky_count = ?');
      params.push(patch.flakyCount);
    }
    if (patch.skippedCount !== undefined) {
      fields.push('skipped_count = ?');
      params.push(patch.skippedCount);
    }
    if (patch.durationMs !== undefined) {
      fields.push('duration_ms = ?');
      params.push(patch.durationMs);
    }
    if (patch.finishedAt !== undefined) {
      fields.push('finished_at = ?');
      params.push(patch.finishedAt);
    }
    if (fields.length === 0) return this.findById(id);

    params.push(id);
    this.db.prepare(`UPDATE runs SET ${fields.join(', ')} WHERE id = ?`).run(...params);
    return this.findById(id);
  }
}
