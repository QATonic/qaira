import type { SqliteDatabase } from '../sqlite.js';
import { Workflow, type WorkflowState, type WorkflowStatus } from '@qaira/shared';

interface WorkflowRow {
  id: string;
  command: string;
  args_json: string;
  state: string;
  mode: string;
  status: string;
  blocked_reason: string | null;
  cost_tokens: number;
  cost_usd_cents: number;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

function rowToWorkflow(row: WorkflowRow): Workflow {
  return Workflow.parse({
    id: row.id,
    command: row.command,
    args: JSON.parse(row.args_json) as Record<string, unknown>,
    state: row.state,
    mode: row.mode,
    status: row.status,
    blockedReason: row.blocked_reason,
    cost: { tokens: row.cost_tokens, usdCents: row.cost_usd_cents },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at,
  });
}

export class WorkflowsRepository {
  constructor(private readonly db: SqliteDatabase) {}

  create(input: Workflow): Workflow {
    const w = Workflow.parse(input);
    this.db
      .prepare(
        `INSERT INTO workflows
          (id, command, args_json, state, mode, status, blocked_reason,
           cost_tokens, cost_usd_cents, created_at, updated_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        w.id,
        w.command,
        JSON.stringify(w.args),
        w.state,
        w.mode,
        w.status,
        w.blockedReason,
        w.cost.tokens,
        w.cost.usdCents,
        w.createdAt,
        w.updatedAt,
        w.finishedAt,
      );
    return w;
  }

  findById(id: string): Workflow | null {
    const row = this.db.prepare('SELECT * FROM workflows WHERE id = ?').get(id) as
      | WorkflowRow
      | undefined;
    return row ? rowToWorkflow(row) : null;
  }

  list(opts: { status?: WorkflowStatus; limit?: number; sinceIso?: string } = {}): Workflow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.status) {
      where.push('status = ?');
      params.push(opts.status);
    }
    if (opts.sinceIso !== undefined) {
      where.push('created_at >= ?');
      params.push(opts.sinceIso);
    }
    const limit = opts.limit ?? 100;
    const sql = `SELECT * FROM workflows ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params, limit) as WorkflowRow[];
    return rows.map(rowToWorkflow);
  }

  /** Update mutable fields. `id` and `createdAt` cannot change. */
  update(
    id: string,
    patch: {
      state?: WorkflowState;
      status?: WorkflowStatus;
      blockedReason?: string | null;
      costTokens?: number;
      costUsdCents?: number;
      finishedAt?: string | null;
    },
  ): Workflow | null {
    const fields: string[] = [];
    const params: unknown[] = [];
    if (patch.state !== undefined) {
      fields.push('state = ?');
      params.push(patch.state);
    }
    if (patch.status !== undefined) {
      fields.push('status = ?');
      params.push(patch.status);
    }
    if (patch.blockedReason !== undefined) {
      fields.push('blocked_reason = ?');
      params.push(patch.blockedReason);
    }
    if (patch.costTokens !== undefined) {
      fields.push('cost_tokens = ?');
      params.push(patch.costTokens);
    }
    if (patch.costUsdCents !== undefined) {
      fields.push('cost_usd_cents = ?');
      params.push(patch.costUsdCents);
    }
    if (patch.finishedAt !== undefined) {
      fields.push('finished_at = ?');
      params.push(patch.finishedAt);
    }
    fields.push('updated_at = ?');
    params.push(new Date().toISOString());

    if (fields.length === 1) return this.findById(id);

    params.push(id);
    this.db.prepare(`UPDATE workflows SET ${fields.join(', ')} WHERE id = ?`).run(...params);
    return this.findById(id);
  }

  /**
   * Atomically claim an exclusive, time-bounded execution lease on a
   * workflow. Succeeds (returns true) iff the workflow is currently
   * unleased OR its lease has expired (a crashed runner). A live lease
   * held by another `owner` returns false — the caller must NOT proceed.
   *
   * The single conditional UPDATE is atomic at the SQLite level, so this
   * is safe across processes sharing the DB file (WAL mode, one writer).
   */
  acquireLease(id: string, owner: string, nowIso: string, expiresAtIso: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE workflows
            SET lease_owner = ?, lease_expires_at = ?, updated_at = ?
          WHERE id = ?
            AND (lease_owner IS NULL OR lease_owner = ? OR lease_expires_at < ?)`,
      )
      .run(owner, expiresAtIso, nowIso, id, owner, nowIso);
    return res.changes > 0;
  }

  /** Extend an already-held lease (heartbeat). No-op if not the owner. */
  renewLease(id: string, owner: string, nowIso: string, expiresAtIso: string): void {
    this.db
      .prepare(
        `UPDATE workflows SET lease_expires_at = ?, updated_at = ?
          WHERE id = ? AND lease_owner = ?`,
      )
      .run(expiresAtIso, nowIso, id, owner);
  }

  /** When the current lease expires (ISO time), or null when unleased. */
  leaseExpiresAt(id: string): string | null {
    const row = this.db
      .prepare('SELECT lease_expires_at AS expiresAt FROM workflows WHERE id = ?')
      .get(id) as { expiresAt: string | null } | undefined;
    return row?.expiresAt ?? null;
  }

  /** Release a lease this owner holds (clears it). No-op if not the owner. */
  releaseLease(id: string, owner: string, nowIso: string): void {
    this.db
      .prepare(
        `UPDATE workflows SET lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
          WHERE id = ? AND lease_owner = ?`,
      )
      .run(nowIso, id, owner);
  }
}
