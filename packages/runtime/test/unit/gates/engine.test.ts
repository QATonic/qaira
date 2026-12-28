import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import { evaluateGate } from '../../../src/gates/engine.js';
import { GatesRepository } from '../../../src/storage/repositories/gates.js';
import { Storage } from '../../../src/storage/db.js';

let storage: Storage;
let logger: AuditLogger;
let gatesRepo: GatesRepository;
let workflowId: string;

beforeEach(() => {
  storage = Storage.open(':memory:');
  workflowId = ulid();
  storage.db
    .prepare(
      `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'test', '{}', 'design_gate', 'LITE', 'running', ?, ?)`,
    )
    .run(workflowId, '2026-05-08T00:00:00Z', '2026-05-08T00:00:00Z');
  logger = new AuditLogger(storage.db);
  gatesRepo = new GatesRepository(storage.db);
});

afterEach(() => {
  storage.close();
});

function call(
  overrides: Partial<Parameters<typeof evaluateGate>[0]> = {},
): ReturnType<typeof evaluateGate> {
  return evaluateGate({
    workflowId,
    skillId: 'design.web',
    gateType: 'design_review',
    phase: 'DESIGN',
    mode: 'LITE',
    riskLevel: 'LOW',
    confidence: 0.85,
    payload: { feature: 'signup' },
    gatesRepo,
    auditLogger: logger,
    ...overrides,
  });
}

function audits(): Array<{ event: string; payload: Record<string, unknown> }> {
  return (
    storage.db
      .prepare('SELECT event, payload_json FROM audit_log WHERE workflow_id = ? ORDER BY id')
      .all(workflowId) as Array<{ event: string; payload_json: string }>
  ).map((r) => ({ event: r.event, payload: JSON.parse(r.payload_json) }));
}

// ── Pass-through actions (skip / notify / auto_approve) ───────────

describe('evaluateGate — pass-through actions', () => {
  it('returns kind=pass + audits gate.evaluated + gate.passed for skip', () => {
    const decision = call({ mode: 'LITE', riskLevel: 'LOW', confidence: 0.95 });
    expect(decision.kind).toBe('pass');
    if (decision.kind === 'pass') expect(decision.action).toBe('skip');
    const events = audits().map((a) => a.event);
    expect(events).toEqual(['gate.evaluated', 'gate.passed']);
  });

  it('does NOT create a gates row for skip (no review needed)', () => {
    call({ mode: 'LITE', riskLevel: 'LOW', confidence: 0.95 });
    expect(gatesRepo.listAllForWorkflow(workflowId)).toEqual([]);
  });

  it('returns kind=pass for notify', () => {
    const decision = call({ mode: 'FULL', riskLevel: 'LOW', confidence: 0.95 });
    expect(decision.kind).toBe('pass');
    if (decision.kind === 'pass') expect(decision.action).toBe('notify');
  });
});

// ── Block (review / deep_review) ──────────────────────────────────

describe('evaluateGate — review action creates a pending gates row', () => {
  it('returns kind=block + creates gates row + audits gate.blocked', () => {
    const decision = call({ mode: 'LITE', riskLevel: 'HIGH', confidence: 0.7 });
    expect(decision.kind).toBe('block');
    if (decision.kind !== 'block') return;
    expect(decision.action).toBe('review');
    expect(decision.gateId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);

    const rows = gatesRepo.listAllForWorkflow(workflowId);
    expect(rows.length).toBe(1);
    expect(rows[0]?.status).toBe('pending');
    expect(rows[0]?.requiredAction).toBe('review');
    expect(rows[0]?.gateType).toBe('design_review');
    expect(rows[0]?.payload).toEqual({ feature: 'signup' });

    const events = audits().map((a) => a.event);
    expect(events).toEqual(['gate.evaluated', 'gate.blocked']);
  });

  it('CRITICAL risk in FULL produces a deep_review block', () => {
    const decision = call({ mode: 'FULL', riskLevel: 'CRITICAL', confidence: 0.5 });
    expect(decision.kind).toBe('block');
    if (decision.kind === 'block') expect(decision.action).toBe('deep_review');
    expect(gatesRepo.listAllForWorkflow(workflowId)[0]?.requiredAction).toBe('deep_review');
  });

  it('persists the workflow + gateType so listPending can find it across processes', () => {
    call({ mode: 'LITE', riskLevel: 'HIGH', confidence: 0.7 });
    const reopened = new GatesRepository(storage.db);
    const pending = reopened.listPending(workflowId);
    expect(pending.length).toBe(1);
    expect(pending[0]?.gateType).toBe('design_review');
  });
});

// ── Resume short-circuit (existing pending gate) ──────────────────

describe('evaluateGate — re-entry while pending', () => {
  it('returns block for the same gateType when a pending row already exists (no duplicate)', () => {
    // First pass creates a pending gate.
    const first = call({ mode: 'LITE', riskLevel: 'HIGH', confidence: 0.7 });
    expect(first.kind).toBe('block');

    // Second pass finds it and returns block without creating another.
    const second = call({ mode: 'LITE', riskLevel: 'HIGH', confidence: 0.7 });
    expect(second.kind).toBe('block');
    if (second.kind === 'block' && first.kind === 'block') {
      expect(second.gateId).toBe(first.gateId);
    }
    expect(gatesRepo.listAllForWorkflow(workflowId).length).toBe(1);
  });
});

// ── Non-interactive auto-resolution ───────────────────────────────

describe('evaluateGate — non-interactive auto_approve / auto_reject', () => {
  it('auto_approve resolves the gate as approved + audits gate.expired', () => {
    const decision = call({
      mode: 'LITE',
      riskLevel: 'HIGH',
      confidence: 0.7,
      nonInteractive: true,
      autoExpireOnTimeout: 'auto_approve',
    });
    expect(decision.kind).toBe('pass');
    const row = gatesRepo.listAllForWorkflow(workflowId)[0];
    expect(row?.status).toBe('approved');
    expect(row?.resolvedBy).toBe('system:non_interactive');

    const events = audits().map((a) => a.event);
    expect(events).toContain('gate.expired');
    // gate.passed is NOT emitted on the non-interactive auto-resolve
    // path; the workflow continues based on the decision.kind check
    // alone.
    expect(events).not.toContain('gate.passed');
  });

  it('auto_reject resolves as rejected + returns kind=reject', () => {
    const decision = call({
      mode: 'LITE',
      riskLevel: 'HIGH',
      confidence: 0.7,
      nonInteractive: true,
      autoExpireOnTimeout: 'auto_reject',
    });
    expect(decision.kind).toBe('reject');
    const row = gatesRepo.listAllForWorkflow(workflowId)[0];
    expect(row?.status).toBe('rejected');
  });

  it('default abort policy still produces a block (CI users opt out via auto_approve)', () => {
    const decision = call({
      mode: 'LITE',
      riskLevel: 'HIGH',
      confidence: 0.7,
      nonInteractive: true,
      // no autoExpireOnTimeout → default 'abort'
    });
    expect(decision.kind).toBe('block');
  });
});
