import type { SqliteDatabase } from '../sqlite.js';
import { Artifact, ulid, type ArtifactType } from '@qaira/shared';

interface ArtifactRow {
  id: string;
  workflow_id: string;
  skill_id: string;
  type: string;
  path: string;
  content_hash: string;
  confidence: number;
  created_at: string;
}

function rowToArtifact(row: ArtifactRow): Artifact {
  return Artifact.parse({
    id: row.id,
    workflowId: row.workflow_id,
    skillId: row.skill_id,
    type: row.type,
    path: row.path,
    contentHash: row.content_hash,
    confidence: row.confidence,
    createdAt: row.created_at,
  });
}

export class ArtifactsRepository {
  constructor(private readonly db: SqliteDatabase) {}

  create(input: Artifact): Artifact {
    const a = Artifact.parse(input);
    this.db
      .prepare(
        `INSERT INTO artifacts
          (id, workflow_id, skill_id, type, path, content_hash, confidence, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(a.id, a.workflowId, a.skillId, a.type, a.path, a.contentHash, a.confidence, a.createdAt);
    return a;
  }

  /**
   * Record a file artifact once: a row for the same workflow, path and content
   * hash is returned instead of a duplicate (a resumed workflow republishes).
   */
  recordOnce(input: Omit<Artifact, 'id' | 'createdAt'>): Artifact {
    const existing = this.listByWorkflow(input.workflowId).find(
      (a) => a.path === input.path && a.contentHash === input.contentHash,
    );
    return existing ?? this.create({ ...input, id: ulid(), createdAt: new Date().toISOString() });
  }

  findById(id: string): Artifact | null {
    const row = this.db.prepare('SELECT * FROM artifacts WHERE id = ?').get(id) as
      | ArtifactRow
      | undefined;
    return row ? rowToArtifact(row) : null;
  }

  listByWorkflow(workflowId: string, type?: ArtifactType): Artifact[] {
    const sql = type
      ? 'SELECT * FROM artifacts WHERE workflow_id = ? AND type = ? ORDER BY created_at'
      : 'SELECT * FROM artifacts WHERE workflow_id = ? ORDER BY created_at';
    const params = type ? [workflowId, type] : [workflowId];
    const rows = this.db.prepare(sql).all(...params) as ArtifactRow[];
    return rows.map(rowToArtifact);
  }
}
