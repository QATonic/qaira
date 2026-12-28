import { createRequire } from 'node:module';
import type { DatabaseSync as DatabaseSyncType, StatementSync } from 'node:sqlite';

// Load node:sqlite via createRequire rather than a static `import`. node:sqlite
// is a Node built-in newer than the resolvers in esbuild (tsup bundle) and Vite
// (vitest), both of which strip the `node:` prefix and then fail to resolve a
// bare `sqlite`. A runtime require of the prefixed builtin sidesteps both — and
// Node resolves it natively. (Types still come from the static type-only import.)
interface NodeSqliteModule {
  DatabaseSync: new (location: string) => DatabaseSyncType;
}
const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire('node:sqlite') as NodeSqliteModule;
type DatabaseSync = DatabaseSyncType;

/**
 * Thin adapter over Node's built-in `node:sqlite` (`DatabaseSync`) that exposes
 * the small better-sqlite3-shaped surface the Qaira storage layer already uses:
 * `prepare().{run,get,all}`, `exec`, `pragma`, `transaction`, `close`.
 *
 * Why: better-sqlite3 is a NATIVE module (node-gyp / prebuilt `.node` binary),
 * which fails to install in locked-down CI / proxied / unusual-Node environments
 * — the #1 first-run blocker testers reported. `node:sqlite` (unflagged from Node
 * 22.13; Node 22 still labels it experimental) is built into the runtime: zero native compile, always present. The adapter
 * keeps the call sites identical so the migration is driver-only — the audit-chain
 * and repository SQL are untouched.
 *
 * node:sqlite is a near-drop-in: `StatementSync.run()` returns
 * `{ changes, lastInsertRowid }` (same shape better-sqlite3 gives), `get()`/`all()`
 * match, and positional `?` params bind the same way. The only gaps are the
 * `.pragma()` and `.transaction()` HELPERS, shimmed below.
 */

/** A prepared statement — the subset of better-sqlite3's Statement we rely on. */
export interface SqliteStatement {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

class StatementAdapter implements SqliteStatement {
  constructor(private readonly stmt: StatementSync) {}

  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint } {
    // node:sqlite's run() returns { changes, lastInsertRowid } — same shape.
    return this.stmt.run(...(params as never[]));
  }

  get(...params: unknown[]): unknown {
    return this.stmt.get(...(params as never[]));
  }

  all(...params: unknown[]): unknown[] {
    return this.stmt.all(...(params as never[]));
  }
}

export class SqliteDb {
  private readonly db: DatabaseSync;
  /** Current nesting depth of `transaction()` — drives BEGIN vs SAVEPOINT. */
  private txDepth = 0;

  constructor(location: string) {
    // node:sqlite opens/creates a file path the same way better-sqlite3 does;
    // ':memory:' yields an in-process ephemeral DB.
    this.db = new DatabaseSync(location);
  }

  prepare(sql: string): SqliteStatement {
    return new StatementAdapter(this.db.prepare(sql));
  }

  exec(sql: string): void {
    this.db.exec(sql);
  }

  /**
   * better-sqlite3-compatible `pragma()`. Two call shapes are used in the repo:
   *   - a SET:  `pragma('journal_mode = WAL')` / `pragma('foreign_keys = ON')`
   *   - a READ: `pragma('journal_mode', { simple: true })` → the scalar value
   * node:sqlite has no pragma helper, so route through exec/prepare. A statement
   * containing `=` is a set (no useful result); otherwise it's a read.
   */
  pragma(source: string, opts: { simple?: boolean } = {}): unknown {
    const isSet = source.includes('=');
    if (isSet) {
      this.db.exec(`PRAGMA ${source}`);
      return undefined;
    }
    const rows = this.db.prepare(`PRAGMA ${source}`).all() as Array<Record<string, unknown>>;
    if (opts.simple === true) {
      // better-sqlite3 { simple: true } returns the first column of the first row.
      const first = rows[0];
      if (first === undefined) return undefined;
      const keys = Object.keys(first);
      return keys.length > 0 ? first[keys[0]!] : undefined;
    }
    return rows;
  }

  /**
   * better-sqlite3-compatible `transaction(fn)`: returns a callable that runs
   * `fn` atomically, rolling back on throw. node:sqlite has no transaction
   * helper, so wrap explicitly — and like better-sqlite3, be **savepoint-aware**
   * so NESTED `transaction()` calls don't error with "cannot start a transaction
   * within a transaction". The outermost call uses BEGIN/COMMIT/ROLLBACK; a
   * nested call uses a uniquely-named SAVEPOINT / RELEASE / ROLLBACK TO.
   */
  transaction<A extends unknown[], R>(fn: (...args: A) => R): (...args: A) => R {
    return (...args: A): R => {
      const nested = this.txDepth > 0;
      const savepoint = `qaira_sp_${this.txDepth}`;
      // IMMEDIATE takes the write lock before the body reads anything. A deferred BEGIN lets two
      // processes read the same state (e.g. the audit chain head) and then both write on top of
      // it; under WAL the second writer's upgrade fails with SQLITE_BUSY that busy_timeout
      // cannot wait out. Every outer transaction here writes, so the stronger lock is free.
      this.db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
      this.txDepth += 1;
      try {
        const result = fn(...args);
        this.db.exec(nested ? `RELEASE ${savepoint}` : 'COMMIT');
        this.txDepth -= 1;
        return result;
      } catch (err) {
        this.txDepth -= 1;
        try {
          // Roll back this level, then release the savepoint frame (nested) /
          // nothing more to do at the top level after ROLLBACK.
          this.db.exec(nested ? `ROLLBACK TO ${savepoint}` : 'ROLLBACK');
          if (nested) this.db.exec(`RELEASE ${savepoint}`);
        } catch {
          /* a failed rollback shouldn't mask the original error */
        }
        throw err;
      }
    };
  }

  close(): void {
    this.db.close();
  }
}

/** Type alias for files that previously imported `Database.Database`. */
export type SqliteDatabase = SqliteDb;
