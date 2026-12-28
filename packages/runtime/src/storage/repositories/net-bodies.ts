import { gzipSync, gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import type { SqliteDatabase } from '../sqlite.js';

interface NetBodyRowSql {
  hash: string;
  compressed: Uint8Array;
  size_raw: number;
}

/**
 * Repository for `net_bodies` — content-addressed, gzip-compressed request /
 * response bodies, deduped across all runs by sha256 of their canonical form.
 *
 * Most responses repeat run-to-run, so content addressing collapses storage to
 * one row per distinct body. node:sqlite binds a Buffer/Uint8Array straight to
 * a BLOB column (the SqliteDb adapter passes params through unchanged), so no
 * base64 round-trip is needed.
 */
export class NetBodiesRepository {
  constructor(private readonly db: SqliteDatabase) {}

  /**
   * Store a canonical body and return its hash (the ref stored on the request
   * row). Idempotent: an already-present hash is left untouched (`INSERT OR
   * IGNORE`), so two runs producing the same body share one BLOB. The caller
   * passes the ALREADY-canonicalized + redacted bytes — secrets must never
   * reach here.
   */
  putBody(canonical: Buffer): string {
    const hash = createHash('sha256').update(canonical).digest('hex');
    const compressed = gzipSync(canonical);
    this.db
      .prepare('INSERT OR IGNORE INTO net_bodies (hash, compressed, size_raw) VALUES (?, ?, ?)')
      .run(hash, compressed, canonical.byteLength);
    return hash;
  }

  /** Retrieve + decompress a body by hash, or null if absent (e.g. GC'd). */
  getBody(hash: string): Buffer | null {
    const row = this.db.prepare('SELECT * FROM net_bodies WHERE hash = ?').get(hash) as
      | NetBodyRowSql
      | undefined;
    if (row === undefined) return null;
    return gunzipSync(Buffer.from(row.compressed));
  }

  has(hash: string): boolean {
    const row = this.db.prepare('SELECT 1 AS present FROM net_bodies WHERE hash = ?').get(hash) as
      | { present: number }
      | undefined;
    return row !== undefined;
  }

  /**
   * Garbage-collect bodies no longer referenced by any net_requests row. Called
   * after pruning old runs (retainRuns). Refcounting is implicit: a body is live
   * iff some request still points at it via req_body_ref / resp_body_ref.
   * Returns the number of orphaned bodies deleted.
   */
  gcOrphans(): number {
    const result = this.db
      .prepare(
        `DELETE FROM net_bodies
         WHERE hash NOT IN (
           SELECT req_body_ref FROM net_requests WHERE req_body_ref IS NOT NULL
           UNION
           SELECT resp_body_ref FROM net_requests WHERE resp_body_ref IS NOT NULL
         )`,
      )
      .run();
    return Number(result.changes);
  }
}
