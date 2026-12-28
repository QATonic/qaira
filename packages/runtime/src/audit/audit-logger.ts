import type { SqliteDatabase, SqliteStatement } from '../storage/sqlite.js';
import {
  AuditEntry,
  type AuditEvent,
  type Actor,
  type ModelCall,
  type Phase,
  GENESIS_HASH,
  ulid,
} from '@qaira/shared';
import { anchorSignatureValid, loadAuditKey, signAnchor, type AuditKey } from './audit-key.js';
import { canonicalize } from './canonicalize.js';
import { sha256Hex } from './hash.js';

export interface AuditLoggerOptions {
  /**
   * Key that signs the chain head. `undefined` loads the configured key
   * (QAIRA_AUDIT_KEY or the key file); `null` means unsigned.
   */
  auditKey?: AuditKey | null;
}

/** How the chain head's signature checks out against the configured key. */
export type AnchorSignatureStatus =
  | 'verified'
  | 'unsigned'
  | 'invalid'
  | 'other_key'
  | 'no_key'
  | 'empty';

/** Portable record of the chain head, for `qaira history --export-anchor`. */
export interface ExportedAnchor {
  format: 'qaira.audit-anchor.v1';
  count: number;
  lastHash: string;
  exportedAt: string;
  keyId?: string;
  signature?: string;
}

/** Append-only triggers created by 0001_init.sql. */
const APPEND_ONLY_TRIGGERS = ['audit_log_no_update', 'audit_log_no_delete'] as const;

/**
 * Names of append-only triggers missing from the database. They only stop
 * accidental writes (anyone with file access can drop them), so a missing
 * trigger is a tamper signal rather than a guarantee.
 */
export function findMissingAppendOnlyTriggers(db: SqliteDatabase): string[] {
  const present = new Set(
    (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'audit_log'")
        .all() as Array<{ name: string }>
    ).map((t) => t.name),
  );
  return APPEND_ONLY_TRIGGERS.filter((name) => !present.has(name));
}

/**
 * Input for `AuditLogger.append()` — the writer assigns id, prevHash, hash,
 * and timestamp itself. Callers describe the event payload only.
 */
export interface AppendAuditInput {
  workflowId: string;
  phase: Phase;
  skillId: string | null;
  event: AuditEvent;
  payload: Record<string, unknown>;
  modelCall?: ModelCall | null;
  actor: Actor;
  actorId?: string | null;
  /** Override the timestamp (used in tests for determinism). */
  timestamp?: string;
}

export interface VerifyChainOptions {
  /** Restrict verification to a single workflow's audit slice. */
  workflowId?: string;
}

export interface VerifyChainResult {
  valid: boolean;
  totalChecked: number;
  /**
   * If invalid, the id of the first entry whose recomputed hash didn't match
   * the recorded one (or whose prev_hash didn't link to its predecessor).
   * For an anchor (tail-truncation) failure there is no single broken row,
   * so this is omitted and `reason` explains the count/head mismatch.
   */
  brokenAt?: string;
  /** Diagnostic string describing what broke. */
  reason?: string;
}

/** The config key holding the tamper-evident chain anchor. */
const CHAIN_ANCHOR_KEY = 'audit.chain_anchor';

/**
 * Tamper-evident head of the GLOBAL audit chain. Recorded in the `config`
 * table and updated in the SAME transaction as every append, so the chain
 * can't shrink without the anchor disagreeing. Catches tail-truncation
 * (rows lopped off the end), a restored stale DB (count mismatch), and
 * deletes via any path that bypasses the append writer — cases the
 * forward-walk verify alone cannot see because the surviving prefix is
 * still internally consistent.
 */
interface ChainAnchor {
  count: number;
  lastHash: string;
  /** Fingerprint of the key that signed this head (defect 2). */
  keyId?: string;
  /** HMAC-SHA256 over `count` + `lastHash`. */
  signature?: string;
  /**
   * Why a head that was signed before is unsigned now. Sticky for
   * `previous_signature_invalid`: once a forged head is seen, later appends
   * never re-sign it.
   */
  unsignedReason?: 'no_key' | 'previous_signature_invalid';
}

interface AuditLogRow {
  id: string;
  workflow_id: string;
  phase: string;
  skill_id: string | null;
  event: string;
  payload_json: string;
  model_call_json: string | null;
  prev_hash: string;
  hash: string;
  timestamp: string;
  actor: string;
  actor_id: string | null;
}

function rowToEntry(row: AuditLogRow): AuditEntry {
  return AuditEntry.parse({
    id: row.id,
    workflowId: row.workflow_id,
    phase: row.phase,
    skillId: row.skill_id,
    event: row.event,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    modelCall: row.model_call_json ? JSON.parse(row.model_call_json) : null,
    prevHash: row.prev_hash,
    hash: row.hash,
    timestamp: row.timestamp,
    actor: row.actor,
    actorId: row.actor_id,
  });
}

/**
 * Append-only, hash-chained audit log writer + verifier.
 *
 * Implements QAIRA_Architecture.md §7.3:
 *   hash = SHA-256(canonicalize({...entry, prev_hash}, sans `hash`))
 *
 * The first entry in the table chains off `GENESIS_HASH` (64 hex zeros).
 *
 * Tamper detection has two layers:
 *   1. SQL triggers (0001_init.sql) reject in-DB UPDATE/DELETE on
 *      `audit_log` — defense in depth against accidental writes.
 *   2. `verifyChain` recomputes every hash + prev_hash link AND checks a
 *      tamper-evident anchor (entry count + head hash, in the `config`
 *      table, advanced transactionally on each append).
 *
 * What this DOES detect: any payload/hash edit (recompute mismatch), and
 * tail-truncation / stale-DB rollback (anchor count or head mismatch) —
 * the latter is invisible to a forward hash-walk alone because the
 * surviving prefix is still internally consistent.
 *
 * 3. With an audit key (see audit-key.ts), every append signs the anchor
 *    with HMAC-SHA256. Someone who can write the file but not read the key
 *    can recompute the chain and anchor, but not the signature, so
 *    `anchorSignature()` reports it. An append only re-signs a head whose
 *    previous signature still verifies, so a later legitimate event never
 *    blesses a forgery.
 *
 * What remains: without a key, a full rewrite (or truncation plus a new
 * anchor) is undetectable. With a key, stripping every signature makes the
 * database look like one that predates signing: `anchorSignature()` reports
 * it as unsigned, but the next append re-signs it. A rollback to an older,
 * validly signed copy is invisible from inside the database. An exported
 * anchor (`exportAnchor`) kept elsewhere catches both.
 */
export class AuditLogger {
  private readonly selectLastHashStatement: SqliteStatement;
  private readonly insertStatement: SqliteStatement;
  private readonly anchorExistsStatement: SqliteStatement;
  private readonly readAnchorStatement: SqliteStatement;
  private readonly writeAnchorStatement: SqliteStatement;
  private readonly appendLocked: (input: AppendAuditInput) => AuditEntry;
  private readonly key: AuditKey | null;

  constructor(
    private readonly db: SqliteDatabase,
    opts: AuditLoggerOptions = {},
  ) {
    this.key = opts.auditKey === undefined ? loadAuditKey() : opts.auditKey;
    // Audit append is a hot path. Prepare its fixed statements and transaction
    // once per logger rather than recompiling five statements for every event.
    // This preserves FULL SQLite durability while keeping disk-backed p99 low.
    this.selectLastHashStatement = db.prepare(
      'SELECT hash FROM audit_log ORDER BY rowid DESC LIMIT 1',
    );
    this.insertStatement = db.prepare(
      `INSERT INTO audit_log
        (id, workflow_id, phase, skill_id, event, payload_json,
         model_call_json, prev_hash, hash, timestamp, actor, actor_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    this.anchorExistsStatement = db.prepare('SELECT 1 FROM config WHERE key = ? LIMIT 1');
    this.readAnchorStatement = db.prepare('SELECT value_json FROM config WHERE key = ?');
    this.writeAnchorStatement = db.prepare(
      `INSERT INTO config (key, value_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
    );
    // Build the entry, INSERT it AND advance the tamper-evident anchor in one transaction, so
    // the head it chains off, its row and the anchor's length+head can't drift apart.
    this.appendLocked = db.transaction((input: AppendAuditInput): AuditEntry => {
      const entry = this.buildEntry(input);
      this.insertStatement.run(
        entry.id,
        entry.workflowId,
        entry.phase,
        entry.skillId,
        entry.event,
        JSON.stringify(entry.payload),
        entry.modelCall === null ? null : JSON.stringify(entry.modelCall),
        entry.prevHash,
        entry.hash,
        entry.timestamp,
        entry.actor,
        entry.actorId,
      );
      // Seed from the real row count for legacy databases without an anchor.
      const exists = this.anchorExists();
      const prev = exists ? this.readAnchor() : null;
      const baseCount =
        prev !== null
          ? prev.count + 1
          : (this.db.prepare('SELECT COUNT(*) AS c FROM audit_log').get() as { c: number }).c;
      this.writeAnchor(this.nextAnchor(prev, baseCount, entry.hash), entry.timestamp);
      return entry;
    });
  }

  /**
   * The anchor to write for a new head. Signs it when a key is configured and
   * the previous head is trustworthy: validly signed by this key, or never
   * signed (a database from before signing, or written without the key).
   * A previous signature that fails to verify is never carried forward.
   */
  private nextAnchor(prev: ChainAnchor | null, count: number, lastHash: string): ChainAnchor {
    const head = { count, lastHash };
    const brokenBefore = prev?.unsignedReason === 'previous_signature_invalid';
    if (this.key === null) {
      if (brokenBefore) return { ...head, unsignedReason: 'previous_signature_invalid' };
      const wasSigned = prev?.signature !== undefined || prev?.unsignedReason === 'no_key';
      return wasSigned ? { ...head, unsignedReason: 'no_key' } : head;
    }
    if (brokenBefore) return { ...head, unsignedReason: 'previous_signature_invalid' };
    if (prev?.signature !== undefined) {
      const ok =
        prev.keyId === this.key.id &&
        anchorSignatureValid(this.key, prev.count, prev.lastHash, prev.signature);
      if (!ok) return { ...head, unsignedReason: 'previous_signature_invalid' };
    }
    return { ...head, keyId: this.key.id, signature: signAnchor(this.key, count, lastHash) };
  }

  /**
   * Check the chain head's signature against the configured key. Pair with
   * `verifyChain()`, which checks that the head matches the actual entries.
   */
  anchorSignature(): { status: AnchorSignatureStatus; detail: string } {
    const exists = this.anchorExists();
    if (!exists && this.count() === 0) {
      return { status: 'empty', detail: 'the audit log is empty' };
    }
    const a = exists ? this.readAnchor() : null;
    if (this.key === null) {
      return {
        status: 'no_key',
        detail:
          a?.signature !== undefined
            ? 'the chain head is signed, but no audit key is configured here to check it'
            : 'no audit key is configured, so the chain head is not signed',
      };
    }
    if (a === null || a.signature === undefined) {
      const detail =
        a?.unsignedReason === 'previous_signature_invalid'
          ? 'the chain head is unsigned because its previous signature was invalid when the next event was recorded: the log or its anchor was modified'
          : a?.unsignedReason === 'no_key'
            ? 'the latest events were recorded without the audit key, so the chain head is unsigned'
            : 'the chain head is not signed: either this database was last written before audit signing was set up (it is signed when the next event is recorded), or its signature was removed';
      return { status: 'unsigned', detail };
    }
    if (a.keyId !== this.key.id) {
      return {
        status: 'other_key',
        detail: `the chain head was signed with a different audit key (${a.keyId ?? 'unknown'})`,
      };
    }
    if (!anchorSignatureValid(this.key, a.count, a.lastHash, a.signature)) {
      return {
        status: 'invalid',
        detail: 'the chain head signature does not match: the log or its anchor was rewritten',
      };
    }
    return { status: 'verified', detail: `the chain head is signed with audit key ${a.keyId}` };
  }

  /** The current chain head as a portable anchor (signed when a key is configured). */
  exportAnchor(): ExportedAnchor {
    const count = this.count();
    const lastHash = this.lastHash();
    return {
      format: 'qaira.audit-anchor.v1',
      count,
      lastHash,
      exportedAt: new Date().toISOString(),
      ...(this.key !== null
        ? { keyId: this.key.id, signature: signAnchor(this.key, count, lastHash) }
        : {}),
    };
  }

  /**
   * Check the database against a previously exported anchor: the chain must
   * still contain the exported head at the same position. Catches a rollback
   * to an older copy and a rewrite of history before the export.
   */
  verifyExportedAnchor(input: unknown): { valid: boolean; reason?: string } {
    const a = input as Partial<ExportedAnchor> | null;
    if (
      a === null ||
      typeof a !== 'object' ||
      a.format !== 'qaira.audit-anchor.v1' ||
      typeof a.count !== 'number' ||
      typeof a.lastHash !== 'string'
    ) {
      return { valid: false, reason: 'not a Qaira audit anchor file' };
    }
    if (a.signature !== undefined && this.key !== null) {
      if (a.keyId !== this.key.id) {
        return {
          valid: false,
          reason: 'the exported anchor was signed with a different audit key',
        };
      }
      if (!anchorSignatureValid(this.key, a.count, a.lastHash, a.signature)) {
        return {
          valid: false,
          reason: 'the exported anchor signature is invalid: the file was edited',
        };
      }
    }
    const current = this.count();
    if (current < a.count) {
      return {
        valid: false,
        reason: `the database is older than the exported anchor: it has ${current} entries, the anchor recorded ${a.count}; it was rolled back or replaced`,
      };
    }
    const atAnchor =
      a.count === 0
        ? GENESIS_HASH
        : ((
            this.db
              .prepare('SELECT hash FROM audit_log ORDER BY rowid LIMIT 1 OFFSET ?')
              .get(a.count - 1) as { hash: string } | undefined
          )?.hash ?? GENESIS_HASH);
    if (atAnchor !== a.lastHash) {
      return {
        valid: false,
        reason: `history up to the exported anchor differs: entry ${a.count} now has hash ${atAnchor}, the anchor recorded ${a.lastHash}`,
      };
    }
    return { valid: true };
  }

  /**
   * Append an entry. Assigns id (ULID), prev_hash (from chain head),
   * timestamp (now if not supplied), and computes the hash. Returns the
   * persisted entry.
   */
  append(input: AppendAuditInput): AuditEntry {
    // Read the head, hash and insert under one write lock (the transaction starts IMMEDIATE).
    // Reading the head outside it let two processes chain off the same head, which forked the
    // chain and made `verifyChain` fail on an honest database.
    return this.appendLocked(input);
  }

  private buildEntry(input: AppendAuditInput): AuditEntry {
    const id = ulid();
    const timestamp = input.timestamp ?? new Date().toISOString();
    const prevHash = this.lastHash();
    const modelCall = input.modelCall ?? null;
    const actorId = input.actorId ?? null;

    const entry = AuditEntry.parse({
      id,
      workflowId: input.workflowId,
      phase: input.phase,
      skillId: input.skillId,
      event: input.event,
      payload: input.payload,
      modelCall,
      prevHash,
      hash: '',
      timestamp,
      actor: input.actor,
      actorId,
    });

    const hash = computeEntryHash(entry);
    return { ...entry, hash };
  }

  /** Whether the chain anchor row has ever been written. */
  private anchorExists(): boolean {
    const row = this.anchorExistsStatement.get(CHAIN_ANCHOR_KEY) as { 1: number } | undefined;
    return row !== undefined;
  }

  /** Read the chain anchor, or a genesis anchor (0 entries) when unset. */
  private readAnchor(): ChainAnchor {
    const row = this.readAnchorStatement.get(CHAIN_ANCHOR_KEY) as
      | { value_json: string }
      | undefined;
    if (row === undefined) return { count: 0, lastHash: GENESIS_HASH };
    try {
      const parsed = JSON.parse(row.value_json) as Partial<ChainAnchor>;
      if (typeof parsed.count === 'number' && typeof parsed.lastHash === 'string') {
        return {
          count: parsed.count,
          lastHash: parsed.lastHash,
          ...(typeof parsed.keyId === 'string' ? { keyId: parsed.keyId } : {}),
          ...(typeof parsed.signature === 'string' ? { signature: parsed.signature } : {}),
          ...(parsed.unsignedReason === 'no_key' ||
          parsed.unsignedReason === 'previous_signature_invalid'
            ? { unsignedReason: parsed.unsignedReason }
            : {}),
        };
      }
    } catch {
      /* fall through to genesis */
    }
    return { count: 0, lastHash: GENESIS_HASH };
  }

  /** Upsert the chain anchor row. */
  private writeAnchor(anchor: ChainAnchor, updatedAt: string): void {
    this.writeAnchorStatement.run(CHAIN_ANCHOR_KEY, JSON.stringify(anchor), updatedAt);
  }

  /**
   * Hash of the most recent entry (chain head). Returns `GENESIS_HASH` when
   * the log is empty. Pass `workflowId` to scope to a single workflow — useful
   * for per-workflow chain verification, less useful for live writers (they
   * always chain off the global head).
   */
  lastHash(workflowId?: string): string {
    const sql = workflowId
      ? 'SELECT hash FROM audit_log WHERE workflow_id = ? ORDER BY rowid DESC LIMIT 1'
      : 'SELECT hash FROM audit_log ORDER BY rowid DESC LIMIT 1';
    const row = workflowId
      ? (this.db.prepare(sql).get(workflowId) as { hash: string } | undefined)
      : (this.selectLastHashStatement.get() as { hash: string } | undefined);
    return row?.hash ?? GENESIS_HASH;
  }

  /**
   * List audit entries in id-order. Optionally scope to a single
   * workflow and/or limit. Used by `qaira history` (W4-T4).
   */
  listEntries(opts: { workflowId?: string; event?: string; limit?: number } = {}): AuditEntry[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.workflowId !== undefined) {
      where.push('workflow_id = ?');
      params.push(opts.workflowId);
    }
    if (opts.event !== undefined) {
      where.push('event = ?');
      params.push(opts.event);
    }
    let sql = `SELECT * FROM audit_log${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY rowid`;
    if (opts.limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(opts.limit);
    }
    const rows = this.db.prepare(sql).all(...params) as AuditLogRow[];
    return rows.map(rowToEntry);
  }

  /** Number of entries in the log (or in a workflow's slice). */
  count(workflowId?: string): number {
    const sql = workflowId
      ? 'SELECT COUNT(*) as count FROM audit_log WHERE workflow_id = ?'
      : 'SELECT COUNT(*) as count FROM audit_log';
    const row = workflowId
      ? (this.db.prepare(sql).get(workflowId) as { count: number })
      : (this.db.prepare(sql).get() as { count: number });
    return row.count;
  }

  /**
   * Walk the chain in id-order, recompute each hash, and verify the
   * prev_hash linkage. Returns `{ valid: true, totalChecked }` on a clean
   * chain or `{ valid: false, brokenAt, reason, totalChecked }` at the first
   * inconsistency.
   */
  verifyChain(opts: VerifyChainOptions = {}): VerifyChainResult {
    const sql = opts.workflowId
      ? 'SELECT * FROM audit_log WHERE workflow_id = ? ORDER BY rowid'
      : 'SELECT * FROM audit_log ORDER BY rowid';
    const rows = opts.workflowId
      ? (this.db.prepare(sql).all(opts.workflowId) as AuditLogRow[])
      : (this.db.prepare(sql).all() as AuditLogRow[]);

    let expectedPrev = GENESIS_HASH;
    let checked = 0;

    for (const row of rows) {
      checked++;
      const entry = rowToEntry(row);

      if (!opts.workflowId && entry.prevHash !== expectedPrev) {
        return {
          valid: false,
          totalChecked: checked,
          brokenAt: entry.id,
          reason: `prev_hash mismatch: expected ${expectedPrev}, got ${entry.prevHash}`,
        };
      }

      const recomputed = computeEntryHash(entry);
      if (recomputed !== entry.hash) {
        return {
          valid: false,
          totalChecked: checked,
          brokenAt: entry.id,
          reason: `hash mismatch: payload tampered or canonicalization drift`,
        };
      }

      expectedPrev = entry.hash;
    }

    // Tamper-evident anchor check (GLOBAL chain only — per-workflow slices
    // don't carry their own anchor). The surviving chain can be internally
    // perfect yet have had entries lopped off the END; the anchor records
    // the expected length + head so that truncation is detectable.
    //
    // A DB created before anchoring existed has rows but no anchor row.
    // Don't false-positive on it: the absence of an anchor means "legacy,
    // not truncated". (New appends will create the anchor going forward.)
    if (!opts.workflowId && this.anchorExists()) {
      const anchor = this.readAnchor();
      if (checked !== anchor.count) {
        return {
          valid: false,
          totalChecked: checked,
          reason: `chain length mismatch: anchor expects ${anchor.count} entr${anchor.count === 1 ? 'y' : 'ies'}, found ${checked} — entries were truncated or the DB was rolled back`,
        };
      }
      if (expectedPrev !== anchor.lastHash) {
        return {
          valid: false,
          totalChecked: checked,
          reason: `chain head mismatch: anchor head ${anchor.lastHash} != actual head ${expectedPrev}`,
        };
      }
    }

    return { valid: true, totalChecked: checked };
  }
}

/**
 * Compute the canonical hash for an entry. The `hash` field is excluded from
 * the canonical input (otherwise the hash would have to predict its own
 * value). All other fields contribute, including `prev_hash`.
 */
export function computeEntryHash(entry: AuditEntry): string {
  const { hash: _ignored, ...rest } = entry;
  void _ignored;
  return sha256Hex(canonicalize(rest));
}
