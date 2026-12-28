/**
 * Live test H5: the cost cap overshot (30 calls > 20, $1.27 > $1.00) because
 * it was checked only before a skill and after a handler — not before each
 * model call. Validation retries and the per-test classify / defect loops ran
 * unchecked. It also ended with exit 5 and `workflow_failed` because the
 * reason did not name the error code. The budget is now checked before every
 * model call.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ulid } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import { failureReasonCode } from '../../../src/generation/errors.js';
import { Orchestrator } from '../../../src/orchestrator/orchestrator.js';
import type { SkillRegistry } from '../../../src/orchestrator/state-handlers/types.js';
import { SkillRunner } from '../../../src/skills/runner.js';
import { Storage } from '../../../src/storage/db.js';
import { MockLlmClient } from '../../../src/test-helpers/mock-llm-client.js';

let storage: Storage;
let audit: AuditLogger;
beforeEach(() => {
  storage = Storage.open(':memory:');
  audit = new AuditLogger(storage.db);
});
afterEach(() => storage.close());

// requirements.intake demands { ok: true }; the model keeps sending { ok: false }.
const strict = {
  id: 'requirements.intake',
  phase: 'REQUIREMENTS' as const,
  description: 'fixture',
  modelTier: 2 as const,
  inputSchema: z.unknown(),
  outputSchema: z.object({ ok: z.literal(true) }),
  allowedTools: [],
  systemPrompt: () => '',
  userPrompt: () => '',
  confidenceFn: () => 0.9,
};

function invalid(llm: MockLlmClient, n: number): void {
  for (let i = 0; i < n; i++) {
    llm.enqueue({ toolCalls: [{ id: ulid(), name: 'submit', input: { ok: false } }] });
  }
}

describe('SkillRunner — budget check before each model call', () => {
  it('asks before every attempt, retries included, and stops when refused', async () => {
    const llm = new MockLlmClient();
    invalid(llm, 3);
    const workflowId = ulid();
    storage.db
      .prepare(
        `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
         VALUES (?, 'test', '{}', 'created', 'LITE', 'running', '2026-01-01', '2026-01-01')`,
      )
      .run(workflowId);
    let asked = 0;
    const err = await new SkillRunner()
      .run(
        strict,
        {
          workflowId,
          projectMemory: '',
          prior: {},
          auditLogger: audit,
          llm,
          beforeModelCall: () => {
            asked++;
            if (asked === 2) throw new Error('budget exhausted');
          },
        },
        {},
      )
      .catch((e: unknown) => e);
    expect((err as Error).message).toBe('budget exhausted');
    expect(asked).toBe(2);
    expect(llm.callCount()).toBe(1);
  });
});

describe('Orchestrator — the call cap holds inside a skill', () => {
  it('never makes more model calls than the cap, and names the error code', async () => {
    const llm = new MockLlmClient();
    invalid(llm, 3);
    const orchestrator = new Orchestrator({
      prepareGeneratedTests: async () => {},
      checkGeneratedTests: async () => null,
      storage,
      auditLogger: audit,
      llm,
      skills: { 'requirements.intake': strict } as unknown as SkillRegistry,
      costCap: { maxCalls: 2, maxUsdCents: 10_000 },
    });
    const result = await orchestrator.startWorkflow({
      command: 'test',
      mode: 'LITE',
      args: { description: 'x' },
    });
    expect(result.finalState).toBe('failed');
    expect(llm.callCount()).toBe(2);
    expect(failureReasonCode(result.blockedReason)).toBe('qaira.workflow.cost_cap_exceeded');
    expect(result.blockedReason).toMatch(/llm\.maxLlmCallsPerWorkflow/);
    const events = audit.listEntries({ workflowId: result.workflowId }).map((e) => e.event);
    expect(events).toContain('workflow.cost_cap_exceeded');
  });
});

describe('failureReasonCode', () => {
  it('reads a stable code prefix from a stored failure reason', () => {
    expect(failureReasonCode('qaira.workflow.cost_cap_exceeded: Stopped at 20 calls.')).toBe(
      'qaira.workflow.cost_cap_exceeded',
    );
    expect(failureReasonCode('qaira.generation.validation_failed: x')).toBe(
      'qaira.generation.validation_failed',
    );
    expect(failureReasonCode('Something broke')).toBeUndefined();
    expect(failureReasonCode(null)).toBeUndefined();
  });
});
