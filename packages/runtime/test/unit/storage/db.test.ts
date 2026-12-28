import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Storage } from '../../../src/storage/db.js';
import { StorageError } from '../../../src/storage/errors.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-db-'));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('Storage.open (in-memory)', () => {
  it('opens, runs default migrations, and creates expected tables', () => {
    const s = Storage.open(':memory:');
    const tables = s.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as Array<{ name: string }>;
    const names = tables.map((t) => t.name);

    for (const expected of [
      '__migrations',
      'workflows',
      'audit_log',
      'artifacts',
      'runs',
      'test_results',
      'gates',
      'mcp_servers',
      'visual_baselines',
      'visual_diffs',
      'config',
    ]) {
      expect(names).toContain(expected);
    }
    s.close();
  });

  it('enables foreign_keys on open', () => {
    const s = Storage.open(':memory:');
    const fk = s.db.pragma('foreign_keys', { simple: true });
    expect(fk).toBe(1);
    s.close();
  });

  it('applies the 0002 migration: lease columns, error_stack, and the unique baseline index', () => {
    const s = Storage.open(':memory:');
    const wfCols = (
      s.db.prepare('PRAGMA table_info(workflows)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(wfCols).toContain('lease_owner');
    expect(wfCols).toContain('lease_expires_at');

    const trCols = (
      s.db.prepare('PRAGMA table_info(test_results)').all() as Array<{ name: string }>
    ).map((c) => c.name);
    expect(trCols).toContain('error_stack');

    const indexes = (
      s.db.prepare("PRAGMA index_list('visual_baselines')").all() as Array<{
        name: string;
        unique: number;
      }>
    ).filter((i) => i.unique === 1);
    expect(indexes.some((i) => i.name === 'idx_baselines_name_viewport_unique')).toBe(true);
    s.close();
  });

  it('skipMigrations leaves the DB schema empty (only PRAGMAs applied)', () => {
    const s = Storage.open(':memory:', { skipMigrations: true });
    const tables = s.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
    expect(tables).toEqual([]);
    s.close();
  });

  it('runMigrations is idempotent on an already-migrated DB', () => {
    const s = Storage.open(':memory:');
    const result = s.runMigrations();
    expect(result.applied).toEqual([]);
    expect(result.skipped.length).toBeGreaterThanOrEqual(1);
    s.close();
  });

  it('isWalEnabled returns false for :memory: DBs (WAL is unsupported)', () => {
    const s = Storage.open(':memory:');
    expect(s.isWalEnabled()).toBe(false);
    s.close();
  });

  it('close() makes further operations throw', () => {
    const s = Storage.open(':memory:');
    s.close();
    expect(() => s.runMigrations()).toThrow(StorageError);
    expect(() => s.isWalEnabled()).toThrow(StorageError);
  });

  it('close() is idempotent', () => {
    const s = Storage.open(':memory:');
    s.close();
    expect(() => s.close()).not.toThrow();
  });
});

describe('Storage.open (file-backed)', () => {
  it('creates the DB file and enables WAL mode', () => {
    const dbPath = path.join(tmpDir, 'workflows.db');
    const s = Storage.open(dbPath);
    expect(s.path).toBe(dbPath);
    expect(s.isWalEnabled()).toBe(true);
    s.close();
  });

  it('reopening the same file does not re-apply migrations', () => {
    const dbPath = path.join(tmpDir, 'workflows.db');

    const s1 = Storage.open(dbPath);
    s1.close();

    const s2 = Storage.open(dbPath);
    const reapply = s2.runMigrations();
    expect(reapply.applied).toEqual([]); // already applied last time
    s2.close();
  });
});
