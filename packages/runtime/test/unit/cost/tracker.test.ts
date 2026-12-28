import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid, WorkflowError } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import { CostTracker, DEFAULT_COST_CAP } from '../../../src/cost/index.js';
import { costCapError, costCapGuard } from '../../../src/cost/tracker.js';
import { Storage } from '../../../src/storage/db.js';

let storage: Storage;
let logger: AuditLogger;
let workflowId: string;
let tracker: CostTracker;

beforeEach(() => {
  storage = Storage.open(':memory:');
  workflowId = ulid();
  storage.db
    .prepare(
      `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'test', '{}', 'running', 'LITE', 'running', ?, ?)`,
    )
    .run(workflowId, '2026-05-08T00:00:00Z', '2026-05-08T00:00:00Z');
  logger = new AuditLogger(storage.db);
  tracker = new CostTracker(storage.db);
});

afterEach(() => {
  storage.close();
});

function appendModelCall(usdCents: number, skillId = 'design.web'): void {
  logger.append({
    workflowId,
    phase: 'DESIGN',
    skillId,
    event: 'model.called',
    payload: { attempt: 1, stopReason: 'tool_use' },
    modelCall: {
      model: 'claude-sonnet-4-6',
      inputTokens: 100,
      outputTokens: 50,
      latencyMs: 1234,
      costUsdCents: usdCents,
      retries: 0,
    },
    actor: 'agent',
  });
}

describe('CostTracker.current', () => {
  it('returns zeros when no model calls were made', () => {
    expect(tracker.current(workflowId)).toEqual({ calls: 0, usdCents: 0, tokens: 0 });
  });

  it('returns zeros for an unknown workflow id', () => {
    expect(tracker.current('01HMR0NEVERMADE0000000000')).toEqual({
      calls: 0,
      usdCents: 0,
      tokens: 0,
    });
  });

  it('counts every model.called event and sums costUsdCents', () => {
    appendModelCall(3);
    appendModelCall(5);
    appendModelCall(8);
    expect(tracker.current(workflowId)).toEqual({ calls: 3, usdCents: 16, tokens: 450 });
  });

  it('ignores audit events that are NOT model.called', () => {
    appendModelCall(10);
    logger.append({
      workflowId,
      phase: 'DESIGN',
      skillId: 'design.web',
      event: 'skill.invoked',
      payload: { tier: 2, allowedTools: [] },
      actor: 'system',
    });
    logger.append({
      workflowId,
      phase: 'DESIGN',
      skillId: 'design.web',
      event: 'artifact.created',
      payload: { kind: 'skill_output' },
      actor: 'system',
    });
    expect(tracker.current(workflowId)).toEqual({ calls: 1, usdCents: 10, tokens: 150 });
  });

  it('does not count rows from a different workflow', () => {
    appendModelCall(10);
    // Seed another workflow + model.called to confirm scoping works.
    const otherId = ulid();
    storage.db
      .prepare(
        `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
         VALUES (?, 'test', '{}', 'running', 'LITE', 'running', ?, ?)`,
      )
      .run(otherId, '2026-05-08T00:00:00Z', '2026-05-08T00:00:00Z');
    logger.append({
      workflowId: otherId,
      phase: 'DESIGN',
      skillId: 'design.web',
      event: 'model.called',
      payload: {},
      modelCall: {
        model: 'claude-sonnet-4-6',
        inputTokens: 0,
        outputTokens: 0,
        latencyMs: 0,
        costUsdCents: 999,
        retries: 0,
      },
      actor: 'agent',
    });
    expect(tracker.current(workflowId)).toEqual({ calls: 1, usdCents: 10, tokens: 150 });
    expect(tracker.current(otherId)).toEqual({ calls: 1, usdCents: 999, tokens: 0 });
  });
});

describe('CostTracker.enforce', () => {
  it('does not throw when both ceilings are respected', () => {
    appendModelCall(10);
    appendModelCall(10);
    expect(() => tracker.enforce(workflowId)).not.toThrow();
  });

  it('throws WorkflowError(cost_cap_exceeded) when call count > maxCalls', () => {
    // 21 calls @ $0 each → max 20 calls violated, $0 OK
    for (let i = 0; i < 21; i++) appendModelCall(0);
    try {
      tracker.enforce(workflowId);
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(WorkflowError);
      expect((err as WorkflowError).code).toBe('qaira.workflow.cost_cap_exceeded');
      expect((err as WorkflowError).message).toMatch(/LLM call cap: 21 of 20 calls used/);
      expect((err as WorkflowError).workflowId).toBe(workflowId);
      expect((err as WorkflowError).context).toMatchObject({ calls: 21 });
    }
  });

  it('throws WorkflowError(cost_cap_exceeded) when usdCents > maxUsdCents', () => {
    // 1 call @ 110¢ → 110 > 100 default
    appendModelCall(110);
    try {
      tracker.enforce(workflowId);
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(WorkflowError);
      expect((err as WorkflowError).code).toBe('qaira.workflow.cost_cap_exceeded');
      expect((err as WorkflowError).message).toContain('cost cap: $1.10 of $1.00 spent');
      expect((err as WorkflowError).message).toContain('$1.10');
    }
  });

  it('respects a custom cap (relaxed limits)', () => {
    for (let i = 0; i < 21; i++) appendModelCall(0);
    expect(() => tracker.enforce(workflowId, { maxCalls: 100, maxUsdCents: 1000 })).not.toThrow();
  });

  it('reports cumulative state in the error context', () => {
    for (let i = 0; i < 22; i++) appendModelCall(6);
    try {
      tracker.enforce(workflowId);
    } catch (err) {
      const ctx = (err as WorkflowError).context as { calls: number; usdCents: number };
      // 22 calls × 6¢ = $1.32 → BOTH ceilings violated (20 calls / $1.00);
      // whichever check fires first surfaces; both visible in context.
      expect(ctx.calls).toBe(22);
      expect(ctx.usdCents).toBe(132);
    }
  });

  it('DEFAULT_COST_CAP matches CLAUDE.md (20 calls / 100 cents)', () => {
    expect(DEFAULT_COST_CAP.maxCalls).toBe(20);
    expect(DEFAULT_COST_CAP.maxUsdCents).toBe(100);
  });

  it('passes when calls equal the cap exactly (off-by-one boundary)', () => {
    // The contract is "exceed", not "reach" — 20 calls @ 0¢ stays
    // valid; the 21st tips it over.
    for (let i = 0; i < 20; i++) appendModelCall(0);
    expect(() => tracker.enforce(workflowId)).not.toThrow();
    appendModelCall(0);
    expect(() => tracker.enforce(workflowId)).toThrow();
  });
});

// F3: pre-flight cost-cap checks.

describe('CostTracker.headroom', () => {
  it('reports both axes of remaining budget for a fresh workflow', () => {
    expect(tracker.headroom(workflowId)).toEqual({ calls: 20, usdCents: 100 });
  });

  it('subtracts current usage from the cap', () => {
    appendModelCall(10);
    appendModelCall(15);
    appendModelCall(5);
    expect(tracker.headroom(workflowId)).toEqual({ calls: 17, usdCents: 70 });
  });

  it('returns negative numbers when a cap has been breached', () => {
    for (let i = 0; i < 22; i++) appendModelCall(0);
    const h = tracker.headroom(workflowId);
    expect(h.calls).toBe(-2);
    expect(h.usdCents).toBe(100);
  });
});

describe('CostTracker.wouldExceed (F3 pre-flight)', () => {
  it('returns null when both axes have headroom for the expected call', () => {
    appendModelCall(10);
    expect(tracker.wouldExceed(workflowId, { maxCalls: 15, maxUsdCents: 50 }, 20)).toBeNull();
  });

  it('returns "calls" when one more call would tip the maxCalls cap', () => {
    for (let i = 0; i < 15; i++) appendModelCall(0);
    // 15 calls already; one more = 16 > 15 → 'calls'.
    expect(tracker.wouldExceed(workflowId, { maxCalls: 15, maxUsdCents: 100 }, 1)).toBe('calls');
  });

  it('returns "usd" when expectedCents would tip the maxUsdCents cap', () => {
    appendModelCall(40);
    expect(tracker.wouldExceed(workflowId, { maxCalls: 15, maxUsdCents: 50 }, 20)).toBe('usd');
  });

  it('returns null at the exact boundary (40 + 10 = 50, equal not exceed)', () => {
    appendModelCall(40);
    expect(tracker.wouldExceed(workflowId, { maxCalls: 15, maxUsdCents: 50 }, 10)).toBeNull();
  });

  it('prefers "calls" over "usd" when both would breach', () => {
    for (let i = 0; i < 15; i++) appendModelCall(0);
    appendModelCall(40);
    // 16 calls (one more would be 17 > 15 → calls) AND $0.40 + $0.20 > $0.50 (usd).
    expect(tracker.wouldExceed(workflowId, { maxCalls: 15, maxUsdCents: 50 }, 20)).toBe('calls');
  });
});

// OpenAI live run (O16): the message read as if the stopped workflow could be
// resumed, and suggested --scope minimal to a run already using it.
describe('costCapError — guidance', () => {
  const snap = { calls: 3, usdCents: 12, inputTokens: 0, outputTokens: 0 } as never;
  const cap = { maxCalls: 3, maxUsdCents: 100 };

  it('says to run the command again after raising the cap', () => {
    const err = costCapError('wf', 'calls', snap, cap);
    expect(err.message).toMatch(/run the command again/);
  });

  it('does not suggest --scope minimal when the run already used it', () => {
    expect(costCapError('wf', 'calls', snap, cap).message).toMatch(/--scope minimal/);
    expect(
      costCapError('wf', 'calls', snap, cap, undefined, { scope: 'minimal' }).message,
    ).not.toMatch(/--scope minimal/);
  });
});

// V6-05: commands outside the orchestrator enforce the same cap.
describe('costCapGuard', () => {
  it('allows calls up to the cap, then audits the breach and throws', () => {
    const guard = costCapGuard({
      db: storage.db,
      auditLogger: logger,
      workflowId,
      cap: { maxCalls: 2, maxUsdCents: 10_000 },
    });
    guard();
    appendModelCall(1);
    guard();
    appendModelCall(1);
    expect(() => guard()).toThrow(
      /qaira\.workflow\.cost_cap_exceeded: Stopped at the LLM call cap/,
    );
    const breaches = storage.db
      .prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'workflow.cost_cap_exceeded'")
      .get() as { n: number };
    expect(breaches.n).toBe(1);
  });

  it('enforces the cents cap', () => {
    const guard = costCapGuard({
      db: storage.db,
      auditLogger: logger,
      workflowId,
      cap: { maxCalls: 100, maxUsdCents: 1 },
    });
    appendModelCall(2);
    expect(() => guard()).toThrow(/Stopped at the cost cap/);
  });
});
