import type { SqliteDatabase } from '../sqlite.js';
import { VisualDiff, VisualDiffClassification, type VisualDiffStatus } from '@qaira/shared';

interface VisualDiffRow {
  id: string;
  workflow_id: string;
  baseline_id: string;
  current_image_path: string;
  diff_image_path: string;
  pixels_changed: number;
  percentage_changed: number;
  classification_json: string | null;
  status: string;
  created_at: string;
  resolved_at: string | null;
}

function rowToDiff(row: VisualDiffRow): VisualDiff {
  return VisualDiff.parse({
    id: row.id,
    workflowId: row.workflow_id,
    baselineId: row.baseline_id,
    currentImagePath: row.current_image_path,
    diffImagePath: row.diff_image_path,
    pixelsChanged: row.pixels_changed,
    percentageChanged: row.percentage_changed,
    classification: row.classification_json
      ? VisualDiffClassification.parse(JSON.parse(row.classification_json))
      : null,
    status: row.status,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  });
}

export class VisualDiffsRepository {
  constructor(private readonly db: SqliteDatabase) {}

  create(input: VisualDiff): VisualDiff {
    const d = VisualDiff.parse(input);
    this.db
      .prepare(
        `INSERT INTO visual_diffs
          (id, workflow_id, baseline_id, current_image_path, diff_image_path,
           pixels_changed, percentage_changed, classification_json, status,
           created_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        d.id,
        d.workflowId,
        d.baselineId,
        d.currentImagePath,
        d.diffImagePath,
        d.pixelsChanged,
        d.percentageChanged,
        d.classification === null ? null : JSON.stringify(d.classification),
        d.status,
        d.createdAt,
        d.resolvedAt,
      );
    return d;
  }

  findById(id: string): VisualDiff | null {
    const row = this.db.prepare('SELECT * FROM visual_diffs WHERE id = ?').get(id) as
      | VisualDiffRow
      | undefined;
    return row ? rowToDiff(row) : null;
  }

  listPending(workflowId?: string): VisualDiff[] {
    const sql = workflowId
      ? "SELECT * FROM visual_diffs WHERE status = 'pending' AND workflow_id = ? ORDER BY created_at"
      : "SELECT * FROM visual_diffs WHERE status = 'pending' ORDER BY created_at";
    const params = workflowId ? [workflowId] : [];
    const rows = this.db.prepare(sql).all(...params) as VisualDiffRow[];
    return rows.map(rowToDiff);
  }

  setClassification(id: string, classification: VisualDiffClassification): VisualDiff | null {
    this.db
      .prepare('UPDATE visual_diffs SET classification_json = ? WHERE id = ?')
      .run(JSON.stringify(VisualDiffClassification.parse(classification)), id);
    return this.findById(id);
  }

  resolve(
    id: string,
    status: Exclude<VisualDiffStatus, 'pending'>,
    resolvedAt: string = new Date().toISOString(),
  ): VisualDiff | null {
    this.db
      .prepare('UPDATE visual_diffs SET status = ?, resolved_at = ? WHERE id = ?')
      .run(status, resolvedAt, id);
    return this.findById(id);
  }
}
