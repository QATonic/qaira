/**
 * Defect 2: the chain head is signed with a key kept outside the database, so
 * rewriting the chain (or truncating it and rewriting the anchor) is detected.
 * Each attack below mirrors examples/qa-review-demo/scripts/tamper.mjs, which
 * drops the append-only triggers first, as an attacker with file access would.
 */
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid } from '@qaira/shared';
import {
  ensureAuditKey,
  loadAuditKey,
  parseAuditKey,
  type AuditKey,
} from '../../../src/audit/audit-key.js';
import {
  AuditLogger,
  computeEntryHash,
  findMissingAppendOnlyTriggers,
} from '../../../src/audit/audit-logger.js';
import { canonicalize } from '../../../src/audit/canonicalize.js';
import { sha256Hex } from '../../../src/audit/hash.js';
import { Storage } from '../../../src/storage/db.js';

const KEY: AuditKey = parseAuditKey('11'.repeat(32), 'env');
const OTHER_KEY: AuditKey = parseAuditKey('22'.repeat(32), 'env');

let dir: string;
let dbPath: string;
let storage: Storage;
let workflowId: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'qaira-audit-sign-'));
  dbPath = path.join(dir, 'workflows.db');
  storage = Storage.open(dbPath);
  workflowId = ulid();
  storage.db
    .prepare(
      `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'run', '{}', 'running', 'LITE', 'running', ?, ?)`,
    )
    .run(workflowId, '2026-10-15T00:00:00Z', '2026-10-15T00:00:00Z');
});

afterEach(() => {
  storage.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
});

function appendN(logger: AuditLogger, n: number): void {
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
}

type Row = Record<string, unknown> & { id: string; payload_json: string; hash: string };

function dropTriggers(): void {
  for (const t of storage.db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name IN ('audit_log','config')",
    )
    .all() as Array<{ name: string }>) {
    storage.db.exec(`DROP TRIGGER ${t.name}`);
  }
}

function rows(): Row[] {
  return storage.db.prepare('SELECT * FROM audit_log ORDER BY id').all() as Row[];
}

function readAnchor(): Record<string, unknown> {
  const r = storage.db
    .prepare("SELECT value_json FROM config WHERE key = 'audit.chain_anchor'")
    .get() as { value_json: string };
  return JSON.parse(r.value_json) as Record<string, unknown>;
}

function writeAnchor(anchor: Record<string, unknown>): void {
  storage.db
    .prepare("UPDATE config SET value_json = ? WHERE key = 'audit.chain_anchor'")
    .run(JSON.stringify(anchor));
}

/** tamper.mjs `truncate+anchor`: drop the last 3 entries and rewrite the anchor. */
function truncateAndReanchor(keepSignatureFields: boolean): void {
  dropTriggers();
  const all = rows();
  for (const r of all.slice(-3)) storage.db.prepare('DELETE FROM audit_log WHERE id = ?').run(r.id);
  const last = all[all.length - 4]!;
  const old = readAnchor();
  writeAnchor({
    ...(keepSignatureFields ? { keyId: old['keyId'], signature: old['signature'] } : {}),
    count: all.length - 3,
    lastHash: last.hash,
  });
}

/** tamper.mjs `full-rewrite`: edit one payload, recompute every hash and the anchor. */
function fullRewrite(keepSignatureFields: boolean): void {
  dropTriggers();
  const all = rows();
  let prev = '0'.repeat(64);
  all.forEach((r, i) => {
    const payload = JSON.parse(r.payload_json) as Record<string, unknown>;
    if (i === Math.floor(all.length / 2)) payload['tampered'] = true;
    const entry = {
      id: r.id,
      workflowId: r['workflow_id'],
      phase: r['phase'],
      skillId: r['skill_id'],
      event: r['event'],
      payload,
      modelCall: r['model_call_json'] ? JSON.parse(r['model_call_json'] as string) : null,
      prevHash: prev,
      timestamp: r['timestamp'],
      actor: r['actor'],
      actorId: r['actor_id'],
    };
    const hash = sha256Hex(canonicalize(entry));
    storage.db
      .prepare('UPDATE audit_log SET payload_json = ?, prev_hash = ?, hash = ? WHERE id = ?')
      .run(JSON.stringify(payload), prev, hash, r.id);
    prev = hash;
  });
  const old = readAnchor();
  writeAnchor({
    ...(keepSignatureFields ? { keyId: old['keyId'], signature: old['signature'] } : {}),
    count: all.length,
    lastHash: prev,
  });
}

describe('signed chain anchor', () => {
  it('signs the anchor on every append and verifies it', () => {
    const logger = new AuditLogger(storage.db, { auditKey: KEY });
    appendN(logger, 7);
    expect(logger.verifyChain().valid).toBe(true);
    expect(logger.anchorSignature()).toMatchObject({ status: 'verified' });
    expect(readAnchor()).toMatchObject({ count: 7, keyId: KEY.id });
  });

  it('detects truncate+anchor that the unsigned checks miss', () => {
    const logger = new AuditLogger(storage.db, { auditKey: KEY });
    appendN(logger, 7);
    truncateAndReanchor(false);
    expect(logger.verifyChain().valid).toBe(true); // the gap this defect is about
    expect(logger.anchorSignature().status).toBe('unsigned');
  });

  it('detects truncate+anchor even when the old signature is copied onto the new anchor', () => {
    const logger = new AuditLogger(storage.db, { auditKey: KEY });
    appendN(logger, 7);
    truncateAndReanchor(true);
    expect(logger.verifyChain().valid).toBe(true);
    expect(logger.anchorSignature().status).toBe('invalid');
  });

  it('detects full-rewrite, and a later legitimate append does not bless it', () => {
    const logger = new AuditLogger(storage.db, { auditKey: KEY });
    appendN(logger, 7);
    fullRewrite(true);
    expect(logger.verifyChain().valid).toBe(true);
    expect(logger.anchorSignature().status).toBe('invalid');

    appendN(logger, 2);
    const after = logger.anchorSignature();
    expect(after.status).toBe('unsigned');
    expect(after.detail).toMatch(/previous signature was invalid/i);
    expect(readAnchor()['unsignedReason']).toBe('previous_signature_invalid');
  });

  it('detects edit-middle and plain truncate as before (no key needed)', () => {
    const logger = new AuditLogger(storage.db, { auditKey: null });
    appendN(logger, 7);
    dropTriggers();
    const mid = rows()[3]!;
    storage.db
      .prepare('UPDATE audit_log SET payload_json = ? WHERE id = ?')
      .run('{"tampered":true}', mid.id);
    expect(logger.verifyChain().valid).toBe(false);
  });

  it('reports a database last written before signing as unsigned, and signs it on the next append', () => {
    appendN(new AuditLogger(storage.db, { auditKey: null }), 3);
    const keyed = new AuditLogger(storage.db, { auditKey: KEY });
    expect(keyed.anchorSignature()).toMatchObject({ status: 'unsigned' });
    appendN(keyed, 1);
    expect(keyed.anchorSignature().status).toBe('verified');
  });

  it('marks an append made without the key, so a keyed verify reports it', () => {
    appendN(new AuditLogger(storage.db, { auditKey: KEY }), 2);
    appendN(new AuditLogger(storage.db, { auditKey: null }), 1);
    expect(readAnchor()['unsignedReason']).toBe('no_key');
    const check = new AuditLogger(storage.db, { auditKey: KEY }).anchorSignature();
    expect(check.status).toBe('unsigned');
    expect(check.detail).toMatch(/without the audit key/i);
  });

  it('distinguishes a different key and a missing key', () => {
    appendN(new AuditLogger(storage.db, { auditKey: KEY }), 2);
    expect(new AuditLogger(storage.db, { auditKey: OTHER_KEY }).anchorSignature().status).toBe(
      'other_key',
    );
    expect(new AuditLogger(storage.db, { auditKey: null }).anchorSignature().status).toBe('no_key');
  });

  it('treats an empty log as nothing to sign', () => {
    expect(new AuditLogger(storage.db, { auditKey: KEY }).anchorSignature().status).toBe('empty');
  });

  it('keeps entry hashes unchanged (signing does not alter the chain format)', () => {
    const logger = new AuditLogger(storage.db, { auditKey: KEY });
    appendN(logger, 1);
    const [e] = logger.listEntries();
    expect(computeEntryHash(e!)).toBe(e!.hash);
  });
});

describe('append-only triggers', () => {
  it('reports dropped triggers', () => {
    expect(findMissingAppendOnlyTriggers(storage.db)).toEqual([]);
    dropTriggers();
    expect(findMissingAppendOnlyTriggers(storage.db)).toEqual([
      'audit_log_no_update',
      'audit_log_no_delete',
    ]);
  });
});

describe('exported anchor', () => {
  it('verifies a database that has grown since the export', () => {
    const logger = new AuditLogger(storage.db, { auditKey: KEY });
    appendN(logger, 5);
    const exported = logger.exportAnchor();
    appendN(logger, 3);
    expect(logger.verifyExportedAnchor(exported)).toEqual({ valid: true });
  });

  it('detects a rollback to an older copy of the database', () => {
    const logger = new AuditLogger(storage.db, { auditKey: KEY });
    appendN(logger, 5);
    storage.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    const older = path.join(dir, 'older.db');
    copyFileSync(dbPath, older);
    appendN(logger, 5);
    const exported = logger.exportAnchor();
    storage.close();

    // Restore the older copy. It is internally consistent and validly signed.
    copyFileSync(older, dbPath);
    for (const s of ['-wal', '-shm']) rmSync(dbPath + s, { force: true });
    storage = Storage.open(dbPath);
    const restored = new AuditLogger(storage.db, { auditKey: KEY });
    expect(restored.verifyChain().valid).toBe(true);
    expect(restored.anchorSignature().status).toBe('verified');
    const check = restored.verifyExportedAnchor(exported);
    expect(check.valid).toBe(false);
    expect(check.reason).toMatch(/older than the exported anchor|rolled back/i);
  });

  it('detects history rewritten before the exported point', () => {
    const logger = new AuditLogger(storage.db, { auditKey: null });
    appendN(logger, 6);
    const exported = logger.exportAnchor();
    fullRewrite(false);
    const check = logger.verifyExportedAnchor(exported);
    expect(check.valid).toBe(false);
    expect(check.reason).toMatch(/differs/i);
  });

  it('rejects an exported anchor whose signature was forged', () => {
    const logger = new AuditLogger(storage.db, { auditKey: KEY });
    appendN(logger, 4);
    const exported = { ...logger.exportAnchor(), count: 2 };
    expect(logger.verifyExportedAnchor(exported).reason).toMatch(/signature/i);
  });
});

describe('audit key loading', () => {
  it('reads QAIRA_AUDIT_KEY (hex) and rejects a short or malformed key', () => {
    process.env['QAIRA_AUDIT_KEY'] = 'ab'.repeat(32);
    expect(loadAuditKey()).toMatchObject({ source: 'env' });
    process.env['QAIRA_AUDIT_KEY'] = 'too-short';
    expect(() => loadAuditKey()).toThrow(/QAIRA_AUDIT_KEY/);
  });

  it('creates a 0600 key file once and never overwrites it', () => {
    const file = process.env['QAIRA_AUDIT_KEY_FILE']!;
    expect(loadAuditKey()).toBeNull();
    const first = ensureAuditKey();
    expect(first.created).toBe(true);
    expect(existsSync(file)).toBe(true);
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
    const contents = readFileSync(file, 'utf8');
    const second = ensureAuditKey();
    expect(second.created).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe(contents);
    expect(second.key.id).toBe(first.key.id);
  });
});
