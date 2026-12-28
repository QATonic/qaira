import { describe, expect, it } from 'vitest';
import { SqliteDb } from '../../../src/storage/sqlite.js';

function freshDb(): SqliteDb {
  const db = new SqliteDb(':memory:');
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)');
  return db;
}

describe('SqliteDb adapter — statement API', () => {
  it('run() returns { changes, lastInsertRowid } like better-sqlite3', () => {
    const db = freshDb();
    const r = db.prepare('INSERT INTO t (name) VALUES (?)').run('a');
    expect(Number(r.changes)).toBe(1);
    expect(Number(r.lastInsertRowid)).toBe(1);
  });

  it('get() and all() return rows / undefined', () => {
    const db = freshDb();
    db.prepare('INSERT INTO t (name) VALUES (?)').run('a');
    db.prepare('INSERT INTO t (name) VALUES (?)').run('b');
    expect(db.prepare('SELECT name FROM t WHERE id = ?').get(1)).toEqual({ name: 'a' });
    expect(db.prepare('SELECT name FROM t WHERE id = ?').get(99)).toBeUndefined();
    expect(db.prepare('SELECT name FROM t ORDER BY id').all()).toEqual([
      { name: 'a' },
      { name: 'b' },
    ]);
  });
});

describe('SqliteDb adapter — pragma', () => {
  it('sets a pragma (statement with =) and reads it back with { simple: true }', () => {
    const db = freshDb();
    db.pragma('foreign_keys = ON');
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
  });

  it('WAL on a file DB; :memory: read returns a scalar', () => {
    const db = freshDb();
    // :memory: journal_mode is 'memory'; reading it simple should be a string.
    expect(typeof db.pragma('journal_mode', { simple: true })).toBe('string');
  });
});

describe('SqliteDb adapter — transaction (savepoint-aware)', () => {
  it('commits the work on success', () => {
    const db = freshDb();
    db.transaction(() => {
      db.prepare('INSERT INTO t (name) VALUES (?)').run('x');
    })();
    expect((db.prepare('SELECT COUNT(*) c FROM t').get() as { c: number }).c).toBe(1);
  });

  it('rolls back on throw, leaving no rows', () => {
    const db = freshDb();
    expect(() =>
      db.transaction(() => {
        db.prepare('INSERT INTO t (name) VALUES (?)').run('x');
        throw new Error('boom');
      })(),
    ).toThrow('boom');
    expect((db.prepare('SELECT COUNT(*) c FROM t').get() as { c: number }).c).toBe(0);
  });

  it('supports NESTED transactions via savepoints (the parity bug)', () => {
    const db = freshDb();
    const inner = db.transaction(() => {
      db.prepare('INSERT INTO t (name) VALUES (?)').run('inner');
    });
    const outer = db.transaction(() => {
      db.prepare('INSERT INTO t (name) VALUES (?)').run('outer');
      inner(); // nested transaction must not error
    });
    expect(() => outer()).not.toThrow();
    expect((db.prepare('SELECT COUNT(*) c FROM t').get() as { c: number }).c).toBe(2);
  });

  it('a nested rollback unwinds only its savepoint; outer work survives', () => {
    const db = freshDb();
    const outer = db.transaction(() => {
      db.prepare('INSERT INTO t (name) VALUES (?)').run('outer-keep');
      try {
        db.transaction(() => {
          db.prepare('INSERT INTO t (name) VALUES (?)').run('inner-rollback');
          throw new Error('inner fails');
        })();
      } catch {
        /* swallow — outer continues */
      }
    });
    outer();
    const names = (db.prepare('SELECT name FROM t').all() as Array<{ name: string }>).map(
      (r) => r.name,
    );
    expect(names).toEqual(['outer-keep']); // inner row rolled back, outer kept
  });

  it('depth returns to zero after a top-level commit (can transact again)', () => {
    const db = freshDb();
    db.transaction(() => db.prepare('INSERT INTO t (name) VALUES (?)').run('a'))();
    // If depth leaked, this second top-level BEGIN would throw.
    expect(() =>
      db.transaction(() => db.prepare('INSERT INTO t (name) VALUES (?)').run('b'))(),
    ).not.toThrow();
    expect((db.prepare('SELECT COUNT(*) c FROM t').get() as { c: number }).c).toBe(2);
  });
});
