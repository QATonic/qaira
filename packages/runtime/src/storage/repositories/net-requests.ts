import type { SqliteDatabase } from '../sqlite.js';
import { NetRequestRow } from '@qaira/shared';

interface NetRequestRowSql {
  id: string;
  run_id: string;
  step_id: string | null;
  attribution: string;
  target_type: string;
  method: string;
  url_raw: string;
  url_template: string;
  gql_operation: string | null;
  identity_key: string;
  status: number | null;
  error_text: string | null;
  mime: string | null;
  req_hash: string | null;
  resp_hash: string | null;
  shape_hash: string | null;
  req_body_ref: string | null;
  resp_body_ref: string | null;
  body_status: string | null;
  redirects_json: string | null;
  timings_json: string | null;
  initiator_json: string | null;
  wall_start: string;
}

function rowToNetRequest(row: NetRequestRowSql): NetRequestRow {
  return NetRequestRow.parse({
    id: row.id,
    runId: row.run_id,
    stepId: row.step_id,
    attribution: row.attribution,
    targetType: row.target_type,
    method: row.method,
    urlRaw: row.url_raw,
    urlTemplate: row.url_template,
    gqlOperation: row.gql_operation,
    identityKey: row.identity_key,
    status: row.status,
    errorText: row.error_text,
    mime: row.mime,
    reqHash: row.req_hash,
    respHash: row.resp_hash,
    shapeHash: row.shape_hash,
    reqBodyRef: row.req_body_ref,
    respBodyRef: row.resp_body_ref,
    bodyStatus: row.body_status,
    redirectsJson: row.redirects_json,
    timingsJson: row.timings_json,
    initiatorJson: row.initiator_json,
    wallStart: row.wall_start,
  });
}

/** Repository for `net_requests` — one row per captured request within a run. */
export class NetRequestsRepository {
  constructor(private readonly db: SqliteDatabase) {}

  create(input: NetRequestRow): NetRequestRow {
    const r = NetRequestRow.parse(input);
    this.db
      .prepare(
        `INSERT INTO net_requests
          (id, run_id, step_id, attribution, target_type, method, url_raw,
           url_template, gql_operation, identity_key, status, error_text, mime,
           req_hash, resp_hash, shape_hash, req_body_ref, resp_body_ref,
           body_status, redirects_json, timings_json, initiator_json, wall_start)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.id,
        r.runId,
        r.stepId,
        r.attribution,
        r.targetType,
        r.method,
        r.urlRaw,
        r.urlTemplate,
        r.gqlOperation,
        r.identityKey,
        r.status,
        r.errorText,
        r.mime,
        r.reqHash,
        r.respHash,
        r.shapeHash,
        r.reqBodyRef,
        r.respBodyRef,
        r.bodyStatus,
        r.redirectsJson,
        r.timingsJson,
        r.initiatorJson,
        r.wallStart,
      );
    return r;
  }

  /** Bulk insert in one transaction — a run can produce hundreds of requests. */
  createMany(rows: readonly NetRequestRow[]): void {
    const insert = this.db.transaction((items: readonly NetRequestRow[]) => {
      for (const item of items) this.create(item);
    });
    insert(rows);
  }

  listByRun(runId: string): NetRequestRow[] {
    const rows = this.db
      .prepare('SELECT * FROM net_requests WHERE run_id = ? ORDER BY wall_start ASC')
      .all(runId) as NetRequestRowSql[];
    return rows.map(rowToNetRequest);
  }

  listByRunStep(runId: string, stepId: string | null): NetRequestRow[] {
    const sql =
      stepId === null
        ? 'SELECT * FROM net_requests WHERE run_id = ? AND step_id IS NULL ORDER BY wall_start ASC'
        : 'SELECT * FROM net_requests WHERE run_id = ? AND step_id = ? ORDER BY wall_start ASC';
    const rows = (
      stepId === null ? this.db.prepare(sql).all(runId) : this.db.prepare(sql).all(runId, stepId)
    ) as NetRequestRowSql[];
    return rows.map(rowToNetRequest);
  }

  deleteByRun(runId: string): void {
    this.db.prepare('DELETE FROM net_requests WHERE run_id = ?').run(runId);
  }
}
