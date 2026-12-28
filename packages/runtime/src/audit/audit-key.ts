/**
 * The audit signing key (defect 2).
 *
 * The hash chain alone can be recomputed by anyone who can write the
 * database file. Signing the chain head with HMAC-SHA256 under a key kept
 * OUTSIDE the database means a rewrite can't produce a valid signature.
 *
 * Sources, in order:
 *   1. QAIRA_AUDIT_KEY — hex or base64, at least 32 bytes (CI secrets).
 *   2. The key file: QAIRA_AUDIT_KEY_FILE, else ~/.config/qaira/audit.key,
 *      created by `qaira init` with mode 0600 in a 0700 directory. (Windows
 *      ignores POSIX modes; the file sits in the user's profile instead.)
 * No new dependency: an OS keychain would need one (e.g. keytar).
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { QairaError } from '@qaira/shared';
import { readAuditKeyEnv, readAuditKeyFileEnv } from '../config/env.js';

export type AuditKey = {
  bytes: Buffer;
  /** Short, non-secret fingerprint recorded next to signatures. */
  id: string;
  source: 'env' | 'file';
  /** Key file path, when the key came from a file. */
  path?: string;
};

const MIN_KEY_BYTES = 32;

/** Where the key file lives (it may not exist yet). */
export function auditKeyFilePath(): string {
  return readAuditKeyFileEnv() ?? path.join(homedir(), '.config', 'qaira', 'audit.key');
}

/**
 * Parse key material (hex or base64).
 * @throws When it decodes to fewer than 32 bytes.
 */
export function parseAuditKey(text: string, source: 'env' | 'file', file?: string): AuditKey {
  const t = text.trim();
  const bytes =
    /^[0-9a-fA-F]+$/u.test(t) && t.length % 2 === 0
      ? Buffer.from(t, 'hex')
      : Buffer.from(t, 'base64');
  if (bytes.length < MIN_KEY_BYTES) {
    const where = source === 'env' ? 'QAIRA_AUDIT_KEY' : `the audit key file ${file ?? ''}`.trim();
    throw new QairaError({
      code: 'qaira.audit.key_invalid',
      message:
        `${where} must hold at least ${MIN_KEY_BYTES} bytes of key material (hex or base64); ` +
        `generate one with \`node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"\`.`,
    });
  }
  const id = createHash('sha256')
    .update('qaira.audit-key-id.v1')
    .update(bytes)
    .digest('hex')
    .slice(0, 16);
  return { bytes, id, source, ...(file !== undefined ? { path: file } : {}) };
}

/**
 * The configured key, or `null` when none is set up.
 * @throws When the configured key is malformed (fail loudly, never silently unsigned).
 */
export function loadAuditKey(): AuditKey | null {
  const env = readAuditKeyEnv();
  if (env !== undefined) return parseAuditKey(env, 'env');
  const file = auditKeyFilePath();
  if (!existsSync(file)) return null;
  return parseAuditKey(readFileSync(file, 'utf8'), 'file', file);
}

/**
 * Return the configured key, creating the key file when there is none.
 * Never overwrites an existing file (a new key would orphan old signatures).
 */
export function ensureAuditKey(): { key: AuditKey; created: boolean } {
  const existing = loadAuditKey();
  if (existing !== null) return { key: existing, created: false };
  const file = auditKeyFilePath();
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  // 'wx' fails if another process created it meanwhile; fall back to reading it.
  try {
    writeFileSync(file, `${randomBytes(MIN_KEY_BYTES).toString('hex')}\n`, {
      mode: 0o600,
      flag: 'wx',
    });
    chmodSync(file, 0o600);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    return { key: loadAuditKey()!, created: false };
  }
  return { key: loadAuditKey()!, created: true };
}

function anchorMessage(count: number, lastHash: string): string {
  return `qaira.audit-anchor.v1\n${count}\n${lastHash}`;
}

/** HMAC-SHA256 over the chain head. */
export function signAnchor(key: AuditKey, count: number, lastHash: string): string {
  return createHmac('sha256', key.bytes).update(anchorMessage(count, lastHash)).digest('hex');
}

/** Constant-time check of an anchor signature. */
export function anchorSignatureValid(
  key: AuditKey,
  count: number,
  lastHash: string,
  signature: string,
): boolean {
  const expected = Buffer.from(signAnchor(key, count, lastHash), 'hex');
  const given = Buffer.from(signature, 'hex');
  return given.length === expected.length && timingSafeEqual(given, expected);
}
