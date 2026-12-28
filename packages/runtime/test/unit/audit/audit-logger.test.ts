import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { GENESIS_HASH, ulid } from '@qaira/shared';
import {
  AuditLogger,
  computeEntryHash,
  type AppendAuditInput,
} from '../../../src/audit/audit-logger.js';
import { Storage } from '../../../src/storage/db.js';

let s: Storage;
let logger: AuditLogger;
let workflowId: string;

beforeEach(() => {
  s = Storage.open(':memory:');
  // Seed a workflow so foreign-key references resolve.
  workflowId = ulid();
  s.db
    .prepare(
      `INSERT INTO workflows
        (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'test', '{}', 'created', 'LITE', 'running', ?, ?)`,
    )
    .run(workflowId, '2026-05-02T00:00:00Z', '2026-05-02T00:00:00Z');
  logger = new AuditLogger(s.db);
});

afterEach(() => {
  s.close();
});

function makeInput(overrides: Partial<AppendAuditInput> = {}): AppendAuditInput {
  return {
    workflowId,
    phase: 'DESIGN',
    skillId: 'design.web',
    event: 'skill.invoked',
    payload: { iteration: 1 },
    actor: 'agent',
    timestamp: '2026-05-02T00:00:01Z',
    ...overrides,
  };
}

describe('AuditLogger.append', () => {
  it('first entry chains off GENESIS_HASH', () => {
    const e = logger.append(makeInput());
    expect(e.prevHash).toBe(GENESIS_HASH);
    expect(e.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(e.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/); // ULID
  });

  it('subsequent entries chain off the previous hash', () => {
    const a = logger.append(makeInput({ payload: { i: 1 } }));
    const b = logger.append(makeInput({ payload: { i: 2 } }));
    const c = logger.append(makeInput({ payload: { i: 3 } }));
    expect(b.prevHash).toBe(a.hash);
    expect(c.prevHash).toBe(b.hash);
  });

  it('hash matches the canonical recomputed hash', () => {
    const e = logger.append(makeInput());
    expect(computeEntryHash(e)).toBe(e.hash);
  });

  it('uses the provided timestamp when supplied', () => {
    const e = logger.append(makeInput({ timestamp: '2025-01-01T00:00:00Z' }));
    expect(e.timestamp).toBe('2025-01-01T00:00:00Z');
  });

  it('falls back to the current time when timestamp is omitted', () => {
    const before = Date.now();
    const e = logger.append({
      workflowId,
      phase: 'DESIGN',
      skillId: null,
      event: 'workflow.created',
      payload: {},
      actor: 'system',
    });
    const t = Date.parse(e.timestamp);
    expect(t).toBeGreaterThanOrEqual(before);
    expect(t).toBeLessThanOrEqual(Date.now());
  });

  it('persists modelCall when provided', () => {
    const modelCall = {
      model: 'claude-sonnet-4-7',
      inputTokens: 100,
      outputTokens: 50,
      latencyMs: 1200,
      costUsdCents: 1,
      retries: 0,
    };
    const e = logger.append(makeInput({ modelCall, event: 'model.called' }));
    expect(e.modelCall).toEqual(modelCall);
  });

  it('defaults modelCall to null when omitted', () => {
    const e = logger.append(makeInput());
    expect(e.modelCall).toBeNull();
  });
});

describe('AuditLogger.lastHash + count', () => {
  it('lastHash is GENESIS_HASH when the log is empty', () => {
    expect(logger.lastHash()).toBe(GENESIS_HASH);
  });

  it('lastHash tracks the most recent append', () => {
    const a = logger.append(makeInput({ payload: { i: 1 } }));
    expect(logger.lastHash()).toBe(a.hash);
    const b = logger.append(makeInput({ payload: { i: 2 } }));
    expect(logger.lastHash()).toBe(b.hash);
  });

  it('lastHash scoped to a single workflow returns that workflow head', () => {
    // Seed a second workflow and write an entry there.
    const wfB = ulid();
    s.db
      .prepare(
        `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
         VALUES (?, 'test', '{}', 'created', 'LITE', 'running', ?, ?)`,
      )
      .run(wfB, '2026-05-02T00:00:00Z', '2026-05-02T00:00:00Z');

    const aWf1 = logger.append(makeInput({ workflowId, payload: { i: 1 } }));
    const aWf2 = logger.append(makeInput({ workflowId: wfB, payload: { i: 'other' } }));

    expect(logger.lastHash(workflowId)).toBe(aWf1.hash);
    expect(logger.lastHash(wfB)).toBe(aWf2.hash);
    // Global head is the most recent append regardless of workflow.
    expect(logger.lastHash()).toBe(aWf2.hash);
  });

  it('count returns 0 for empty, scales with appends, and respects workflow filter', () => {
    expect(logger.count()).toBe(0);
    logger.append(makeInput());
    logger.append(makeInput());
    logger.append(makeInput());
    expect(logger.count()).toBe(3);
    expect(logger.count(workflowId)).toBe(3);
    expect(logger.count('does-not-exist')).toBe(0);
  });
});

describe('AuditLogger.verifyChain', () => {
  it('returns valid: true on an empty log', () => {
    const result = logger.verifyChain();
    expect(result).toEqual({ valid: true, totalChecked: 0 });
  });

  it('returns valid: true after a clean sequence of appends', () => {
    for (let i = 0; i < 5; i++) {
      logger.append(makeInput({ payload: { i } }));
    }
    const result = logger.verifyChain();
    expect(result.valid).toBe(true);
    expect(result.totalChecked).toBe(5);
    expect(result.brokenAt).toBeUndefined();
  });

  it('detects payload tampering via hash mismatch', () => {
    const a = logger.append(makeInput({ payload: { i: 1 } }));
    logger.append(makeInput({ payload: { i: 2 } }));

    // Bypass triggers via a temp workaround: drop + recreate triggers, mutate, restore.
    s.db.exec('DROP TRIGGER audit_log_no_update;');
    s.db
      .prepare('UPDATE audit_log SET payload_json = \'{"tampered":true}\' WHERE id = ?')
      .run(a.id);
    s.db.exec(
      `CREATE TRIGGER audit_log_no_update
       BEFORE UPDATE ON audit_log
       BEGIN
         SELECT RAISE(ABORT, 'audit_log is append-only');
       END;`,
    );

    const result = logger.verifyChain();
    expect(result.valid).toBe(false);
    expect(result.brokenAt).toBe(a.id);
    expect(result.reason).toMatch(/hash mismatch/);
  });

  it('detects broken prev_hash linkage between entries', () => {
    logger.append(makeInput({ payload: { i: 1 } }));
    const b = logger.append(makeInput({ payload: { i: 2 } }));

    // Tamper with b.prev_hash so the linkage breaks.
    s.db.exec('DROP TRIGGER audit_log_no_update;');
    s.db
      .prepare('UPDATE audit_log SET prev_hash = ? WHERE id = ?')
      .run('0'.repeat(64).replace(/0$/, '1'), b.id);
    s.db.exec(
      `CREATE TRIGGER audit_log_no_update
       BEFORE UPDATE ON audit_log
       BEGIN
         SELECT RAISE(ABORT, 'audit_log is append-only');
       END;`,
    );

    const result = logger.verifyChain();
    expect(result.valid).toBe(false);
    expect(result.brokenAt).toBe(b.id);
    expect(result.reason).toMatch(/prev_hash mismatch|hash mismatch/);
  });

  it('verifyChain scoped to a workflow only checks that slice', () => {
    const wfB = ulid();
    s.db
      .prepare(
        `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
         VALUES (?, 'test', '{}', 'created', 'LITE', 'running', ?, ?)`,
      )
      .run(wfB, '2026-05-02T00:00:00Z', '2026-05-02T00:00:00Z');

    logger.append(makeInput({ workflowId, payload: { i: 1 } }));
    logger.append(makeInput({ workflowId: wfB, payload: { i: 2 } }));
    logger.append(makeInput({ workflowId, payload: { i: 3 } }));

    const r1 = logger.verifyChain({ workflowId });
    expect(r1.valid).toBe(true);
    expect(r1.totalChecked).toBe(2);

    const r2 = logger.verifyChain({ workflowId: wfB });
    expect(r2.valid).toBe(true);
    expect(r2.totalChecked).toBe(1);
  });
});

// Helper: physically delete audit rows (simulating a file-level attacker
// or corruption), bypassing the append-only DELETE trigger.
function deleteAuditRowsBypassingTrigger(s: Storage, ids: string[]): void {
  s.db.exec('DROP TRIGGER audit_log_no_delete;');
  const del = s.db.prepare('DELETE FROM audit_log WHERE id = ?');
  for (const id of ids) del.run(id);
  s.db.exec(
    `CREATE TRIGGER audit_log_no_delete
     BEFORE DELETE ON audit_log
     BEGIN
       SELECT RAISE(ABORT, 'audit_log is append-only');
     END;`,
  );
}

describe('AuditLogger.verifyChain — tamper-evident anchor (tail truncation)', () => {
  it('advances the anchor count + head on each append', () => {
    expect(logger.verifyChain()).toEqual({ valid: true, totalChecked: 0 });
    for (let i = 0; i < 4; i++) logger.append(makeInput({ payload: { i } }));
    const r = logger.verifyChain();
    expect(r.valid).toBe(true);
    expect(r.totalChecked).toBe(4);
  });

  it('detects tail-truncation — the surviving prefix verifies clean but the anchor disagrees', () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push(logger.append(makeInput({ payload: { i } })).id);

    // Lop off the last two entries (a forward hash-walk of 1..3 is still
    // internally perfect — only the anchor reveals the truncation).
    deleteAuditRowsBypassingTrigger(s, [ids[3]!, ids[4]!]);

    const r = logger.verifyChain();
    expect(r.valid).toBe(false);
    expect(r.totalChecked).toBe(3);
    expect(r.reason).toMatch(/length mismatch|truncat/i);
  });

  it('detects a single dropped tail entry', () => {
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push(logger.append(makeInput({ payload: { i } })).id);
    deleteAuditRowsBypassingTrigger(s, [ids[2]!]);
    const r = logger.verifyChain();
    expect(r.valid).toBe(false);
    expect(r.reason).toMatch(/length mismatch|truncat/i);
  });

  it('does NOT false-positive on a legacy DB that has rows but no anchor', () => {
    // Append normally, then wipe the anchor row to simulate a DB created
    // before anchoring existed. The chain itself is intact, so it must
    // still verify valid (absence of anchor = "legacy", not "truncated").
    for (let i = 0; i < 3; i++) logger.append(makeInput({ payload: { i } }));
    s.db.prepare("DELETE FROM config WHERE key = 'audit.chain_anchor'").run();
    const r = logger.verifyChain();
    expect(r.valid).toBe(true);
    expect(r.totalChecked).toBe(3);
  });

  it('re-anchors correctly when a legacy DB receives a new append (no undercount)', () => {
    // 3 pre-existing rows, anchor removed (legacy), then one fresh append.
    for (let i = 0; i < 3; i++) logger.append(makeInput({ payload: { i } }));
    s.db.prepare("DELETE FROM config WHERE key = 'audit.chain_anchor'").run();
    logger.append(makeInput({ payload: { i: 3 } })); // seeds anchor from true count
    const r = logger.verifyChain();
    expect(r.valid).toBe(true);
    expect(r.totalChecked).toBe(4);
    // And a truncation after re-anchoring is now caught.
    const ids = s.db
      .prepare('SELECT id FROM audit_log ORDER BY id')
      .all()
      .map((row) => (row as { id: string }).id);
    deleteAuditRowsBypassingTrigger(s, [ids[3]!]);
    expect(logger.verifyChain().valid).toBe(false);
  });
});

describe('AuditLogger SQL-level immutability (cross-check with W1-T3 triggers)', () => {
  it('UPDATE is rejected by the audit_log_no_update trigger', () => {
    const e = logger.append(makeInput());
    expect(() =>
      s.db.prepare('UPDATE audit_log SET payload_json = \'{"x":1}\' WHERE id = ?').run(e.id),
    ).toThrowError(/audit_log is append-only/);
  });

  it('DELETE is rejected by the audit_log_no_delete trigger', () => {
    const e = logger.append(makeInput());
    expect(() => s.db.prepare('DELETE FROM audit_log WHERE id = ?').run(e.id)).toThrowError(
      /audit_log is append-only/,
    );
  });
});
