import type { SqliteDatabase } from '../sqlite.js';
import { ConfigRow } from '@qaira/shared';

interface ConfigRowSql {
  key: string;
  value_json: string;
  updated_at: string;
}

function rowToConfig(row: ConfigRowSql): ConfigRow {
  return ConfigRow.parse({
    key: row.key,
    value: JSON.parse(row.value_json),
    updatedAt: row.updated_at,
  });
}

export class ConfigRepository {
  constructor(private readonly db: SqliteDatabase) {}

  /** Insert or replace a config key. Returns the stored row. */
  set(key: string, value: unknown): ConfigRow {
    const row = ConfigRow.parse({ key, value, updatedAt: new Date().toISOString() });
    this.db
      .prepare(
        `INSERT INTO config (key, value_json, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
          value_json = excluded.value_json,
          updated_at = excluded.updated_at`,
      )
      .run(row.key, JSON.stringify(row.value), row.updatedAt);
    return row;
  }

  get(key: string): ConfigRow | null {
    const row = this.db.prepare('SELECT * FROM config WHERE key = ?').get(key) as
      | ConfigRowSql
      | undefined;
    return row ? rowToConfig(row) : null;
  }

  list(): ConfigRow[] {
    const rows = this.db.prepare('SELECT * FROM config ORDER BY key').all() as ConfigRowSql[];
    return rows.map(rowToConfig);
  }

  remove(key: string): void {
    this.db.prepare('DELETE FROM config WHERE key = ?').run(key);
  }
}
