import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMigrations, type RunMigrationsResult } from './migration-runner.js';
import { SqliteDb } from './sqlite.js';
import { StorageError } from './errors.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Default location of the SQL migrations directory. After tsup builds, the
 * postbuild script copies `src/storage/migrations` -> `dist/storage/migrations`,
 * so this resolves correctly in both dev (running from source via vitest) and
 * production (running from dist).
 */
export const DEFAULT_MIGRATIONS_DIR = path.resolve(__dirname, 'migrations');

/** How long a connection waits for another process's write lock before failing. */
export const BUSY_TIMEOUT_MS = 5_000;

export interface OpenDbOptions {
  /** Override the migrations directory (used by tests). */
  migrationsDir?: string;
  /** Skip running migrations on open (used by tests that want a bare DB). */
  skipMigrations?: boolean;
  /** Disable WAL — only useful for `:memory:` DBs where WAL has no benefit. */
  disableWal?: boolean;
}

export class Storage {
  readonly db: SqliteDb;
  readonly path: string;
  private closed = false;

  constructor(db: SqliteDb, dbPath: string) {
    this.db = db;
    this.path = dbPath;
  }

  /**
   * Open or create a SQLite database at `dbPath`, apply pragmas, and run any
   * pending migrations. Pass `:memory:` for an in-process ephemeral DB
   * (recommended for tests).
   */
  static open(dbPath: string, opts: OpenDbOptions = {}): Storage {
    const db = new SqliteDb(dbPath);

    // If pragma or migration setup throws, the underlying connection holds a
    // file lock until close(). Unwind explicitly so the caller doesn't have
    // to deal with a half-opened DB (especially on Windows where stale locks
    // block subsequent rmSync calls).
    try {
      // Pragmas applied before migrations so the schema runs against the right
      // configuration. WAL isn't supported on :memory: DBs and is meaningless
      // for them anyway.
      // Several Qaira processes share one database (`qaira run` beside an agent session, say).
      // node:sqlite defaults to no busy timeout, so a second writer failed at once with
      // "database is locked"; wait for the lock instead. Set first: the WAL switch needs it too.
      db.pragma(`busy_timeout = ${BUSY_TIMEOUT_MS}`);
      if (!opts.disableWal && dbPath !== ':memory:') {
        db.pragma('journal_mode = WAL');
      }
      db.pragma('foreign_keys = ON');

      if (!opts.skipMigrations) {
        const dir = opts.migrationsDir ?? DEFAULT_MIGRATIONS_DIR;
        runMigrations(db, dir);
      }
    } catch (err) {
      try {
        db.close();
      } catch {
        /* swallow secondary close error; we're already failing */
      }
      throw err;
    }

    return new Storage(db, dbPath);
  }

  /**
   * Run any pending migrations against this Storage's DB. Idempotent.
   */
  runMigrations(migrationsDir: string = DEFAULT_MIGRATIONS_DIR): RunMigrationsResult {
    this.assertOpen();
    return runMigrations(this.db, migrationsDir);
  }

  isWalEnabled(): boolean {
    this.assertOpen();
    const row = this.db.pragma('journal_mode', { simple: true });
    return typeof row === 'string' && row.toLowerCase() === 'wal';
  }

  close(): void {
    if (this.closed) return;
    this.db.close();
    this.closed = true;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new StorageError('qaira.storage.closed', 'Storage has been closed.');
    }
  }
}
