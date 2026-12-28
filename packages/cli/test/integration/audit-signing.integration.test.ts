/**
 * Integration (defect 2): the audit chain head is signed with a key kept
 * outside the database, `history --verify` reports rewrites and dropped
 * triggers, and an exported anchor catches a rollback to an older copy.
 */
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditLogger, Storage, canonicalize, sha256Hex } from '@qaira/runtime';
import { ulid } from '@qaira/shared';
import { runHistory } from '../../src/commands/history.js';
import { runInit } from '../../src/commands/init.js';
import { ExitCode } from '../../src/exit-codes.js';

let tmpDir: string;
let dbPath: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-audit-signing-'));
  dbPath = path.join(tmpDir, '.qaira', 'workflows.db');
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function capture(): { text: () => string; restore: () => void } {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
    chunks.push(typeof c === 'string' ? c : c.toString('utf-8'));
    return true;
  });
  return { text: () => chunks.join(''), restore: () => spy.mockRestore() };
}

/** Record `n` events through the normal writer (which signs with the configured key). */
function recordEvents(n: number): void {
  const storage = Storage.open(dbPath, { skipMigrations: true });
  try {
    const workflowId = ulid();
    storage.db
      .prepare(
        `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
         VALUES (?, 'run', '{}', 'completed', 'LITE', 'succeeded', ?, ?)`,
      )
      .run(workflowId, '2026-10-15T00:00:00Z', '2026-10-15T00:00:01Z');
    const logger = new AuditLogger(storage.db);
    for (let i = 0; i < n; i++) {
      logger.append({
        workflowId,
        phase: 'EXECUTION',
        skillId: null,
        event: 'execution.started',
        payload: { i },
        actor: 'system',
      });
    }
  } finally {
    storage.close();
  }
}

/** Run SQL against the database with its triggers dropped, as an attacker would. */
function tamper(fn: (db: Storage['db']) => void): void {
  const storage = Storage.open(dbPath, { skipMigrations: true });
  try {
    for (const t of storage.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name IN ('audit_log','config')",
      )
      .all() as Array<{ name: string }>) {
      storage.db.exec(`DROP TRIGGER ${t.name}`);
    }
    fn(storage.db);
  } finally {
    storage.close();
  }
}

/** tamper.mjs `full-rewrite`: edit one payload, recompute every hash and the anchor. */
function fullRewrite(db: Storage['db']): void {
  const rows = db.prepare('SELECT * FROM audit_log ORDER BY id').all() as Array<
    Record<string, string | null>
  >;
  let prev = '0'.repeat(64);
  rows.forEach((r, i) => {
    const payload = JSON.parse(r['payload_json']!) as Record<string, unknown>;
    if (i === 1) payload['tampered'] = true;
    const hash = sha256Hex(
      canonicalize({
        id: r['id'],
        workflowId: r['workflow_id'],
        phase: r['phase'],
        skillId: r['skill_id'],
        event: r['event'],
        payload,
        modelCall: r['model_call_json'] ? JSON.parse(r['model_call_json']) : null,
        prevHash: prev,
        timestamp: r['timestamp'],
        actor: r['actor'],
        actorId: r['actor_id'],
      }),
    );
    db.prepare('UPDATE audit_log SET payload_json = ?, prev_hash = ?, hash = ? WHERE id = ?').run(
      JSON.stringify(payload),
      prev,
      hash,
      r['id'],
    );
    prev = hash;
  });
  db.prepare("UPDATE config SET value_json = ? WHERE key = 'audit.chain_anchor'").run(
    JSON.stringify({ count: rows.length, lastHash: prev }),
  );
}

async function verify(extra: Record<string, unknown> = {}) {
  const out = capture();
  try {
    const result = await runHistory({ cwd: tmpDir, verify: true, ...extra });
    return { result, text: out.text() };
  } finally {
    out.restore();
  }
}

describe('qaira init creates the audit signing key', () => {
  it('creates the key file once and reuses it', () => {
    const keyFile = process.env['QAIRA_AUDIT_KEY_FILE']!;
    const first = runInit({ cwd: tmpDir, nonInteractive: true, force: true });
    expect(first.auditKey).toMatchObject({ created: true, path: keyFile });
    expect(existsSync(keyFile)).toBe(true);
    const contents = readFileSync(keyFile, 'utf8');
    const second = runInit({ cwd: tmpDir, nonInteractive: true, force: true });
    expect(second.auditKey).toMatchObject({ created: false });
    expect(readFileSync(keyFile, 'utf8')).toBe(contents);
  });
});

describe('history --verify with an audit key', () => {
  beforeEach(() => {
    runInit({ cwd: tmpDir, nonInteractive: true, force: true });
    recordEvents(6);
  });

  it('passes on an untouched, signed log', async () => {
    const { result, text } = await verify();
    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    expect(text).toMatch(/Chain head signed/);
  });

  it('detects full-rewrite', async () => {
    tamper(fullRewrite);
    const { result, text } = await verify();
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(text).toMatch(/not signed|signature/i);
  });

  it('detects truncate+anchor', async () => {
    tamper((db) => {
      const rows = db.prepare('SELECT id, hash FROM audit_log ORDER BY id').all() as Array<{
        id: string;
        hash: string;
      }>;
      for (const r of rows.slice(-3)) db.prepare('DELETE FROM audit_log WHERE id = ?').run(r.id);
      db.prepare("UPDATE config SET value_json = ? WHERE key = 'audit.chain_anchor'").run(
        JSON.stringify({ count: rows.length - 3, lastHash: rows[rows.length - 4]!.hash }),
      );
    });
    const { result } = await verify();
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
  });

  it('reports dropped append-only triggers', async () => {
    tamper(() => undefined);
    const { result, text } = await verify();
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(text).toContain('audit_log_no_update');
    expect(text).toContain('audit_log_no_delete');
  });

  it('detects a rollback to an older database copy using an exported anchor', async () => {
    const older = path.join(tmpDir, 'older.db');
    copyFileSync(dbPath, older);
    recordEvents(4);
    const anchorFile = path.join(tmpDir, 'anchor.json');
    const out = capture();
    try {
      const exported = await runHistory({ cwd: tmpDir, exportAnchorPath: anchorFile });
      expect(exported.exitCode).toBe(ExitCode.SUCCESS);
    } finally {
      out.restore();
    }
    expect(JSON.parse(readFileSync(anchorFile, 'utf8'))).toMatchObject({
      format: 'qaira.audit-anchor.v1',
      count: 10,
    });
    expect((await verify({ anchorPath: anchorFile })).result.exitCode).toBe(ExitCode.SUCCESS);

    // Roll back: the older copy is internally consistent and validly signed.
    copyFileSync(older, dbPath);
    for (const s of ['-wal', '-shm']) rmSync(dbPath + s, { force: true });
    expect((await verify()).result.exitCode).toBe(ExitCode.SUCCESS);
    const { result, text } = await verify({ anchorPath: anchorFile });
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(text).toMatch(/older than the exported anchor/);
  });
});

describe('history --verify without an audit key', () => {
  it('passes but says rewrites cannot be detected', async () => {
    runInit({ cwd: tmpDir, nonInteractive: true, force: true });
    rmSync(process.env['QAIRA_AUDIT_KEY_FILE']!);
    recordEvents(3);
    const { result, text } = await verify();
    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    expect(text).toMatch(/no audit key/i);
    expect(text).toMatch(/--require-signature/);
    expect(result.verify).toMatchObject({ signatureChecked: false, headTrusted: false });
  });

  // V6-13: a verifier without the key must be able to refuse an unvouched head.
  it('fails with --require-signature, and passes it with a valid exported anchor', async () => {
    runInit({ cwd: tmpDir, nonInteractive: true, force: true });
    recordEvents(3);
    const anchorFile = path.join(tmpDir, 'anchor.json');
    expect((await verify({ exportAnchorPath: anchorFile, verify: false })).result.exitCode).toBe(
      ExitCode.SUCCESS,
    );
    rmSync(process.env['QAIRA_AUDIT_KEY_FILE']!);
    const required = await verify({ requireSignature: true });
    expect(required.result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(required.text).toMatch(/--require-signature: the chain head is not vouched for/);
    const anchored = await verify({ requireSignature: true, anchorPath: anchorFile });
    expect(anchored.result.exitCode).toBe(ExitCode.SUCCESS);
    expect(anchored.result.verify).toMatchObject({ signatureChecked: false, headTrusted: true });
  });
});
