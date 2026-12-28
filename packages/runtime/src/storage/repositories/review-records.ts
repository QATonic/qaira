import type { SqliteDatabase } from '../sqlite.js';
import { ReviewRecord, type ReviewKind, type ReviewStatus } from '@qaira/shared';

interface ReviewRecordRow {
  id: string;
  workflow_id: string;
  kind: string;
  subject_id: string;
  summary: string;
  proposal_json: string;
  proposal_hash: string;
  status: string;
  decided_by: string | null;
  reason: string | null;
  decided_at: string | null;
  signature: string | null;
  signature_key_id: string | null;
  superseded_at: string | null;
  created_at: string;
}

function rowToRecord(row: ReviewRecordRow): ReviewRecord {
  return ReviewRecord.parse({
    id: row.id,
    workflowId: row.workflow_id,
    kind: row.kind,
    subjectId: row.subject_id,
    summary: row.summary,
    proposal: JSON.parse(row.proposal_json) as unknown,
    proposalHash: row.proposal_hash,
    status: row.status,
    decidedBy: row.decided_by,
    reason: row.reason,
    decidedAt: row.decided_at,
    signature: row.signature,
    signatureKeyId: row.signature_key_id,
    supersededAt: row.superseded_at,
    createdAt: row.created_at,
  });
}

/**
 * Unified review records (migration 0004). Decided rows are immutable apart
 * from `superseded_at` (enforced by a trigger), and rows are never deleted.
 */
export class ReviewRecordsRepository {
  constructor(private readonly db: SqliteDatabase) {}

  insert(input: ReviewRecord): ReviewRecord {
    const r = ReviewRecord.parse(input);
    this.db
      .prepare(
        `INSERT INTO review_records
          (id, workflow_id, kind, subject_id, summary, proposal_json, proposal_hash,
           status, decided_by, reason, decided_at, signature, signature_key_id,
           superseded_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.id,
        r.workflowId,
        r.kind,
        r.subjectId,
        r.summary,
        JSON.stringify(r.proposal ?? null),
        r.proposalHash,
        r.status,
        r.decidedBy,
        r.reason,
        r.decidedAt,
        r.signature,
        r.signatureKeyId,
        r.supersededAt,
        r.createdAt,
      );
    return r;
  }

  findById(id: string): ReviewRecord | null {
    const row = this.db.prepare('SELECT * FROM review_records WHERE id = ?').get(id) as
      | ReviewRecordRow
      | undefined;
    return row ? rowToRecord(row) : null;
  }

  /** The current (not superseded) record for a subject, or null. */
  currentForSubject(kind: ReviewKind, subjectId: string): ReviewRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM review_records
         WHERE kind = ? AND subject_id = ? AND superseded_at IS NULL
         ORDER BY created_at DESC, id DESC LIMIT 1`,
      )
      .get(kind, subjectId) as ReviewRecordRow | undefined;
    return row ? rowToRecord(row) : null;
  }

  /** True when the subject has records and every one of them was superseded. */
  isSuperseded(kind: ReviewKind, subjectId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total, SUM(CASE WHEN superseded_at IS NULL THEN 1 ELSE 0 END) AS live
         FROM review_records WHERE kind = ? AND subject_id = ?`,
      )
      .get(kind, subjectId) as { total: number; live: number | null };
    return row.total > 0 && (row.live ?? 0) === 0;
  }

  /** Pending, current records, oldest first. */
  listPending(filter: { workflowId?: string; kind?: ReviewKind } = {}): ReviewRecord[] {
    const where = ["status = 'pending'", 'superseded_at IS NULL'];
    const params: string[] = [];
    if (filter.workflowId !== undefined) {
      where.push('workflow_id = ?');
      params.push(filter.workflowId);
    }
    if (filter.kind !== undefined) {
      where.push('kind = ?');
      params.push(filter.kind);
    }
    const rows = this.db
      .prepare(`SELECT * FROM review_records WHERE ${where.join(' AND ')} ORDER BY created_at, id`)
      .all(...params) as ReviewRecordRow[];
    return rows.map(rowToRecord);
  }

  /** Every record, oldest first (verification). */
  listAll(): ReviewRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM review_records ORDER BY created_at, id')
      .all() as ReviewRecordRow[];
    return rows.map(rowToRecord);
  }

  /** Record the decision on a pending record. Returns null when it was not pending. */
  decide(
    id: string,
    decision: {
      status: Exclude<ReviewStatus, 'pending'>;
      decidedBy: string;
      reason: string | null;
      decidedAt: string;
      signature: string | null;
      signatureKeyId: string | null;
    },
  ): ReviewRecord | null {
    const result = this.db
      .prepare(
        `UPDATE review_records
         SET status = ?, decided_by = ?, reason = ?, decided_at = ?, signature = ?,
             signature_key_id = ?
         WHERE id = ? AND status = 'pending' AND superseded_at IS NULL`,
      )
      .run(
        decision.status,
        decision.decidedBy,
        decision.reason,
        decision.decidedAt,
        decision.signature,
        decision.signatureKeyId,
        id,
      );
    return Number(result.changes) === 1 ? this.findById(id) : null;
  }

  /** Mark a record superseded: its proposal changed, so its decision no longer applies. */
  supersede(id: string, at: string): void {
    this.db
      .prepare('UPDATE review_records SET superseded_at = ? WHERE id = ? AND superseded_at IS NULL')
      .run(at, id);
  }
}
