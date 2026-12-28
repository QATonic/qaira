import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SqliteDb } from '../../../src/storage/sqlite.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inspectMigrations, runMigrations } from '../../../src/storage/migration-runner.js';
import { StorageError } from '../../../src/storage/errors.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-migrations-'));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function writeMigration(filename: string, sql: string): void {
  writeFileSync(path.join(tmpDir, filename), sql, 'utf-8');
}

describe('runMigrations', () => {
  it('creates the __migrations table and applies all pending migrations', () => {
    writeMigration('0001_init.sql', 'CREATE TABLE foo (id INTEGER);');
    writeMigration('0002_add.sql', 'CREATE TABLE bar (id INTEGER);');

    const db = new SqliteDb(':memory:');
    const result = runMigrations(db, tmpDir);

    expect(result.applied).toEqual(['0001_init.sql', '0002_add.sql']);
    expect(result.skipped).toEqual([]);
    expect(result.totalKnown).toBe(2);

    // Both tables exist
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='foo'").get(),
    ).toBeDefined();
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='bar'").get(),
    ).toBeDefined();
  });

  it('is idempotent: a second run skips already-applied files', () => {
    writeMigration('0001_init.sql', 'CREATE TABLE foo (id INTEGER);');
    const db = new SqliteDb(':memory:');

    const first = runMigrations(db, tmpDir);
    expect(first.applied).toEqual(['0001_init.sql']);

    const second = runMigrations(db, tmpDir);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual(['0001_init.sql']);
    expect(second.totalKnown).toBe(1);
  });

  it('applies migrations in lexicographic order even when written out of order', () => {
    writeMigration('0002_b.sql', 'CREATE TABLE second (id INTEGER);');
    writeMigration('0001_a.sql', 'CREATE TABLE first (id INTEGER);');
    const db = new SqliteDb(':memory:');

    const result = runMigrations(db, tmpDir);
    expect(result.applied).toEqual(['0001_a.sql', '0002_b.sql']);
  });

  it('throws migration_drift if a previously applied file changes', () => {
    writeMigration('0001_init.sql', 'CREATE TABLE foo (id INTEGER);');
    const db = new SqliteDb(':memory:');
    runMigrations(db, tmpDir);

    // Modify the file after applying
    writeMigration('0001_init.sql', 'CREATE TABLE foo (id INTEGER, x TEXT);');

    expect(() => runMigrations(db, tmpDir)).toThrow(StorageError);
    try {
      runMigrations(db, tmpDir);
    } catch (err) {
      expect((err as StorageError).code).toBe('qaira.storage.migration_drift');
    }
  });

  it('rolls back the transaction when a migration fails', () => {
    writeMigration(
      '0001_bad.sql',
      'CREATE TABLE good (id INTEGER); INSERT INTO does_not_exist VALUES (1);',
    );
    const db = new SqliteDb(':memory:');

    expect(() => runMigrations(db, tmpDir)).toThrow(StorageError);
    try {
      runMigrations(db, tmpDir);
    } catch (err) {
      expect((err as StorageError).code).toBe('qaira.storage.migration_failed');
    }

    // The "good" table should NOT exist (transaction rolled back),
    // and __migrations should not record this file.
    const goodTable = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='good'")
      .get();
    expect(goodTable).toBeUndefined();

    const migrationsRow = db
      .prepare("SELECT * FROM __migrations WHERE filename = '0001_bad.sql'")
      .get();
    expect(migrationsRow).toBeUndefined();
  });

  it('throws migrations_dir_invalid when the directory is missing', () => {
    const db = new SqliteDb(':memory:');
    const missing = path.join(tmpDir, 'does-not-exist');

    expect(() => runMigrations(db, missing)).toThrow(StorageError);
    try {
      runMigrations(db, missing);
    } catch (err) {
      expect((err as StorageError).code).toBe('qaira.storage.migrations_dir_invalid');
    }
  });

  it('throws migrations_dir_invalid when the path is a file, not a directory', () => {
    const filePath = path.join(tmpDir, 'not-a-dir');
    writeFileSync(filePath, 'whatever');
    const db = new SqliteDb(':memory:');

    expect(() => runMigrations(db, filePath)).toThrow(StorageError);
    try {
      runMigrations(db, filePath);
    } catch (err) {
      expect((err as StorageError).code).toBe('qaira.storage.migrations_dir_invalid');
    }
  });

  it('ignores non-.sql files in the migrations directory', () => {
    writeMigration('0001_init.sql', 'CREATE TABLE foo (id INTEGER);');
    writeFileSync(path.join(tmpDir, 'README.md'), '# notes');
    const db = new SqliteDb(':memory:');

    const result = runMigrations(db, tmpDir);
    expect(result.applied).toEqual(['0001_init.sql']);
  });
});

describe('inspectMigrations', () => {
  it('reports all files pending without creating the migrations table', () => {
    writeMigration('0001_init.sql', 'CREATE TABLE foo (id INTEGER);');
    const db = new SqliteDb(':memory:');

    const result = inspectMigrations(db, tmpDir);

    expect(result).toMatchObject({
      applied: [],
      pending: ['0001_init.sql'],
      drifted: [],
      orphaned: [],
      totalFiles: 1,
      totalRecorded: 0,
    });
    expect(
      db.prepare("SELECT name FROM sqlite_master WHERE name = '__migrations'").get(),
    ).toBeUndefined();
  });

  it('reports matching, drifted, pending, and orphaned records without applying changes', () => {
    writeMigration('0001_init.sql', 'CREATE TABLE foo (id INTEGER);');
    writeMigration('0002_add.sql', 'CREATE TABLE bar (id INTEGER);');
    const db = new SqliteDb(':memory:');
    runMigrations(db, tmpDir);
    writeMigration('0002_add.sql', 'CREATE TABLE bar (id INTEGER, name TEXT);');
    writeMigration('0003_pending.sql', 'CREATE TABLE baz (id INTEGER);');
    db.prepare('INSERT INTO __migrations (filename, applied_at, checksum) VALUES (?, ?, ?)').run(
      '0000_orphaned.sql',
      '2026-08-26T00:00:00.000Z',
      'deadbeef',
    );

    const before = (
      db.prepare('SELECT COUNT(*) as count FROM __migrations').get() as { count: number }
    ).count;
    const result = inspectMigrations(db, tmpDir);
    const after = (
      db.prepare('SELECT COUNT(*) as count FROM __migrations').get() as { count: number }
    ).count;

    expect(result.applied).toEqual(['0001_init.sql']);
    expect(result.pending).toEqual(['0003_pending.sql']);
    expect(result.drifted.map((entry) => entry.filename)).toEqual(['0002_add.sql']);
    expect(result.orphaned).toEqual(['0000_orphaned.sql']);
    expect(after).toBe(before);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'baz'").get()).toBeUndefined();
  });
});
