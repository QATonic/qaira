import type { SqliteDatabase } from '../sqlite.js';
import { VisualBaseline } from '@qaira/shared';

interface VisualBaselineRow {
  id: string;
  snapshot_id: string;
  name: string;
  route: string;
  state: string | null;
  viewport: string;
  image_path: string;
  approved_at: string;
  approved_by: string | null;
  workflow_id: string;
}

function rowToBaseline(row: VisualBaselineRow): VisualBaseline {
  return VisualBaseline.parse({
    id: row.id,
    snapshotId: row.snapshot_id,
    name: row.name,
    route: row.route,
    state: row.state,
    viewport: row.viewport,
    imagePath: row.image_path,
    approvedAt: row.approved_at,
    approvedBy: row.approved_by,
    workflowId: row.workflow_id,
  });
}

export class VisualBaselinesRepository {
  constructor(private readonly db: SqliteDatabase) {}

  create(input: VisualBaseline): VisualBaseline {
    const b = VisualBaseline.parse(input);
    this.db
      .prepare(
        `INSERT INTO visual_baselines
          (id, snapshot_id, name, route, state, viewport, image_path,
           approved_at, approved_by, workflow_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        b.id,
        b.snapshotId,
        b.name,
        b.route,
        b.state,
        b.viewport,
        b.imagePath,
        b.approvedAt,
        b.approvedBy,
        b.workflowId,
      );
    return b;
  }

  /**
   * Insert a baseline, or REPLACE the existing one for the same
   * (name, viewport) — the unique key. This is what `qaira snapshot
   * capture --update` wants: a fresh capture overwrites the old baseline
   * in place instead of inserting a duplicate row (the bug the UNIQUE
   * index now also prevents at the DB level). Returns the row that now
   * owns that (name, viewport) — its existing id is preserved on update
   * so visual_diffs FKs stay valid.
   */
  upsert(input: VisualBaseline): VisualBaseline {
    const b = VisualBaseline.parse(input);
    const existing = this.findByNameViewport(b.name, b.viewport);
    if (existing !== null) {
      this.db
        .prepare(
          `UPDATE visual_baselines
             SET snapshot_id = ?, route = ?, state = ?, image_path = ?,
                 approved_at = ?, approved_by = ?, workflow_id = ?
           WHERE id = ?`,
        )
        .run(
          b.snapshotId,
          b.route,
          b.state,
          b.imagePath,
          b.approvedAt,
          b.approvedBy,
          b.workflowId,
          existing.id,
        );
      return { ...b, id: existing.id };
    }
    return this.create(b);
  }

  findById(id: string): VisualBaseline | null {
    const row = this.db.prepare('SELECT * FROM visual_baselines WHERE id = ?').get(id) as
      | VisualBaselineRow
      | undefined;
    return row ? rowToBaseline(row) : null;
  }

  findByNameViewport(name: string, viewport: string): VisualBaseline | null {
    const row = this.db
      .prepare('SELECT * FROM visual_baselines WHERE name = ? AND viewport = ?')
      .get(name, viewport) as VisualBaselineRow | undefined;
    return row ? rowToBaseline(row) : null;
  }

  list(): VisualBaseline[] {
    const rows = this.db
      .prepare('SELECT * FROM visual_baselines ORDER BY name, viewport')
      .all() as VisualBaselineRow[];
    return rows.map(rowToBaseline);
  }

  /** Replace baseline image + bump approval timestamp. */
  updateImage(
    id: string,
    patch: { imagePath: string; approvedAt: string; approvedBy: string | null },
  ): VisualBaseline | null {
    this.db
      .prepare(
        'UPDATE visual_baselines SET image_path = ?, approved_at = ?, approved_by = ? WHERE id = ?',
      )
      .run(patch.imagePath, patch.approvedAt, patch.approvedBy, id);
    return this.findById(id);
  }
}
