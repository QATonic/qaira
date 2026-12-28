import type { SqliteDatabase } from '../sqlite.js';
import { Gate, type GateStatus } from '@qaira/shared';

interface GateRow {
  id: string;
  workflow_id: string;
  skill_id: string;
  gate_type: string;
  risk_level: string;
  confidence: number;
  required_action: string;
  status: string;
  payload_json: string;
  resolved_by: string | null;
  resolution_reason: string | null;
  created_at: string;
  resolved_at: string | null;
}

function rowToGate(row: GateRow): Gate {
  return Gate.parse({
    id: row.id,
    workflowId: row.workflow_id,
    skillId: row.skill_id,
    gateType: row.gate_type,
    riskLevel: row.risk_level,
    confidence: row.confidence,
    requiredAction: row.required_action,
    status: row.status,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    resolvedBy: row.resolved_by,
    resolutionReason: row.resolution_reason,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
  });
}

export class GatesRepository {
  constructor(private readonly db: SqliteDatabase) {}

  create(input: Gate): Gate {
    const g = Gate.parse(input);
    this.db
      .prepare(
        `INSERT INTO gates
          (id, workflow_id, skill_id, gate_type, risk_level, confidence,
           required_action, status, payload_json, resolved_by,
           resolution_reason, created_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        g.id,
        g.workflowId,
        g.skillId,
        g.gateType,
        g.riskLevel,
        g.confidence,
        g.requiredAction,
        g.status,
        JSON.stringify(g.payload),
        g.resolvedBy,
        g.resolutionReason,
        g.createdAt,
        g.resolvedAt,
      );
    return g;
  }

  findById(id: string): Gate | null {
    const row = this.db.prepare('SELECT * FROM gates WHERE id = ?').get(id) as GateRow | undefined;
    return row ? rowToGate(row) : null;
  }

  listPending(workflowId?: string): Gate[] {
    const sql = workflowId
      ? "SELECT * FROM gates WHERE status = 'pending' AND workflow_id = ? ORDER BY created_at"
      : "SELECT * FROM gates WHERE status = 'pending' ORDER BY created_at";
    const params = workflowId ? [workflowId] : [];
    const rows = this.db.prepare(sql).all(...params) as GateRow[];
    return rows.map(rowToGate);
  }

  /**
   * Every gate row for a workflow regardless of status. Used by the
   * orchestrator's gate handlers to short-circuit at resume time:
   * if a gate of the same (workflow, gateType) is already approved
   * or rejected, the FSM proceeds without re-evaluating.
   */
  listAllForWorkflow(workflowId: string): Gate[] {
    const rows = this.db
      .prepare('SELECT * FROM gates WHERE workflow_id = ? ORDER BY created_at')
      .all(workflowId) as GateRow[];
    return rows.map(rowToGate);
  }

  /** Resolve a pending gate (approve / reject / expire). */
  resolve(
    id: string,
    resolution: {
      status: Exclude<GateStatus, 'pending'>;
      resolvedBy: string;
      resolutionReason: string;
      resolvedAt?: string;
    },
  ): Gate | null {
    const at = resolution.resolvedAt ?? new Date().toISOString();
    this.db
      .prepare(
        `UPDATE gates
         SET status = ?, resolved_by = ?, resolution_reason = ?, resolved_at = ?
         WHERE id = ?`,
      )
      .run(resolution.status, resolution.resolvedBy, resolution.resolutionReason, at, id);
    return this.findById(id);
  }
}
