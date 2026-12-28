import type { SqliteDatabase } from '../sqlite.js';
import { NetVolatilityRow } from '@qaira/shared';

interface NetVolatilityRowSql {
  test_id: string;
  identity_key: string;
  json_path: string;
  kind: string;
  learned_at: string;
}

function rowToVolatility(row: NetVolatilityRowSql): NetVolatilityRow {
  return NetVolatilityRow.parse({
    testId: row.test_id,
    identityKey: row.identity_key,
    jsonPath: row.json_path,
    kind: row.kind,
    learnedAt: row.learned_at,
  });
}

/**
 * Repository for `net_volatility` — learned per-field volatility that turns the
 * baseline from "exact replay" into a "stable contract". Phase 2 (diff engine)
 * reads this to suppress VALUE_CHANGED / presence noise; it's defined now so the
 * schema + storage surface are complete in one migration.
 */
export class NetVolatilityRepository {
  constructor(private readonly db: SqliteDatabase) {}

  /** Upsert a volatility entry (idempotent on the composite PK). */
  mark(entry: NetVolatilityRow): void {
    const e = NetVolatilityRow.parse(entry);
    this.db
      .prepare(
        `INSERT INTO net_volatility (test_id, identity_key, json_path, kind, learned_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(test_id, identity_key, json_path)
         DO UPDATE SET kind = excluded.kind, learned_at = excluded.learned_at`,
      )
      .run(e.testId, e.identityKey, e.jsonPath, e.kind, e.learnedAt);
  }

  listByTest(testId: string): NetVolatilityRow[] {
    const rows = this.db
      .prepare('SELECT * FROM net_volatility WHERE test_id = ?')
      .all(testId) as NetVolatilityRowSql[];
    return rows.map(rowToVolatility);
  }

  reset(testId?: string): number {
    const result =
      testId === undefined
        ? this.db.prepare('DELETE FROM net_volatility').run()
        : this.db.prepare('DELETE FROM net_volatility WHERE test_id = ?').run(testId);
    return Number(result.changes);
  }
}
