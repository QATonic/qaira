import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type { SqliteDatabase } from './sqlite.js';
import { StorageError } from './errors.js';

export interface MigrationRecord {
  id: number;
  filename: string;
  appliedAt: string;
  checksum: string;
}

export interface RunMigrationsResult {
  applied: string[]; // filenames newly applied this run
  skipped: string[]; // filenames already present in __migrations
  totalKnown: number; // total in __migrations after this run
}

export interface MigrationDrift {
  filename: string;
  expectedChecksum: string;
  actualChecksum: string;
}

export interface MigrationInspectionResult {
  applied: string[];
  pending: string[];
  drifted: MigrationDrift[];
  orphaned: string[];
  totalFiles: number;
  totalRecorded: number;
}

const MIGRATION_TABLE_DDL = `
  CREATE TABLE IF NOT EXISTS __migrations (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    filename    TEXT NOT NULL UNIQUE,
    applied_at  TEXT NOT NULL,
    checksum    TEXT NOT NULL
  );
`;

function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf-8').digest('hex');
}

/**
 * Apply pending SQL migrations from a directory in lexicographic filename order.
 * Tracks applied migrations in `__migrations` and refuses to re-apply files
 * whose contents have changed since they were first applied (drift).
 *
 * Per QAIRA_DataSchemas.md §3.1:
 * - Forward-only (no down migrations in v0.x)
 * - Each migration runs inside a transaction; failure rolls back schema and
 *   the `__migrations` row
 * - Drift = `qaira.storage.migration_drift`; failure = `qaira.storage.migration_failed`
 */
export function runMigrations(db: SqliteDatabase, migrationsDir: string): RunMigrationsResult {
  ensureDirExists(migrationsDir);
  db.exec(MIGRATION_TABLE_DDL);

  const appliedRows = db
    .prepare('SELECT filename, checksum FROM __migrations ORDER BY id')
    .all() as Array<{ filename: string; checksum: string }>;
  const appliedMap = new Map(appliedRows.map((r) => [r.filename, r.checksum]));

  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const applied: string[] = [];
  const skipped: string[] = [];

  for (const filename of files) {
    const fullPath = path.join(migrationsDir, filename);
    const sql = readFileSync(fullPath, 'utf-8');
    const checksum = sha256Hex(sql);

    const knownChecksum = appliedMap.get(filename);
    if (knownChecksum !== undefined) {
      if (knownChecksum !== checksum) {
        throw new StorageError(
          'qaira.storage.migration_drift',
          `Migration ${filename} was modified after being applied (checksum mismatch). v0.x is forward-only; revert the file or recreate the database.`,
          { context: { filename, expected: knownChecksum, actual: checksum } },
        );
      }
      skipped.push(filename);
      continue;
    }

    const insert = db.prepare(
      'INSERT INTO __migrations (filename, applied_at, checksum) VALUES (?, ?, ?)',
    );
    const apply = db.transaction(() => {
      db.exec(sql);
      insert.run(filename, new Date().toISOString(), checksum);
    });

    try {
      apply();
    } catch (err) {
      throw new StorageError(
        'qaira.storage.migration_failed',
        `Migration ${filename} failed to apply: ${(err as Error).message ?? String(err)}`,
        { cause: err, context: { filename } },
      );
    }

    applied.push(filename);
  }

  const totalKnown = (
    db.prepare('SELECT COUNT(*) as count FROM __migrations').get() as { count: number }
  ).count;
  return { applied, skipped, totalKnown };
}

/**
 * Inspect forward-only migration state without creating tables or applying SQL.
 * Doctor uses this API so a health check can preview pending work and checksum drift safely.
 */
export function inspectMigrations(
  db: SqliteDatabase,
  migrationsDir: string,
): MigrationInspectionResult {
  ensureDirExists(migrationsDir);
  const files = readdirSync(migrationsDir)
    .filter((filename) => filename.endsWith('.sql'))
    .sort();
  const fileChecksums = new Map(
    files.map((filename) => [
      filename,
      sha256Hex(readFileSync(path.join(migrationsDir, filename), 'utf-8')),
    ]),
  );

  const table = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = '__migrations'")
    .get();
  const recordedRows =
    table === undefined
      ? []
      : (db.prepare('SELECT filename, checksum FROM __migrations ORDER BY id').all() as Array<{
          filename: string;
          checksum: string;
        }>);
  const recorded = new Map(recordedRows.map((row) => [row.filename, row.checksum]));

  const applied: string[] = [];
  const pending: string[] = [];
  const drifted: MigrationDrift[] = [];
  for (const filename of files) {
    const actualChecksum = fileChecksums.get(filename)!;
    const expectedChecksum = recorded.get(filename);
    if (expectedChecksum === undefined) {
      pending.push(filename);
    } else if (expectedChecksum !== actualChecksum) {
      drifted.push({ filename, expectedChecksum, actualChecksum });
    } else {
      applied.push(filename);
    }
  }

  const orphaned = recordedRows
    .map((row) => row.filename)
    .filter((filename) => !fileChecksums.has(filename))
    .sort();

  return {
    applied,
    pending,
    drifted,
    orphaned,
    totalFiles: files.length,
    totalRecorded: recordedRows.length,
  };
}

function ensureDirExists(dir: string): void {
  try {
    const s = statSync(dir);
    if (!s.isDirectory()) {
      throw new StorageError(
        'qaira.storage.migrations_dir_invalid',
        `Migrations path is not a directory: ${dir}`,
      );
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new StorageError(
        'qaira.storage.migrations_dir_invalid',
        `Migrations directory does not exist: ${dir}`,
        { cause: err },
      );
    }
    throw err;
  }
}
