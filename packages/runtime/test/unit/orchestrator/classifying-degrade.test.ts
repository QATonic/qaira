/**
 * V6-05 / V6-06: when the cost cap is reached or the provider is unavailable,
 * the classifying state stops calling the model, keeps the run's verdict and
 * reports the failures it did not classify, instead of failing the workflow.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { LlmError, ulid } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import type { LlmClientLike } from '../../../src/llm/types.js';
import { Orchestrator } from '../../../src/orchestrator/orchestrator.js';
import type { SkillRegistry } from '../../../src/orchestrator/state-handlers/types.js';
import { Storage } from '../../../src/storage/db.js';
import { MockLlmClient } from '../../../src/test-helpers/mock-llm-client.js';

const RUN_ID = '01RUNCLASSIFYDEGRADE0000AA';

const registry: SkillRegistry = {
  'classify.result': {
    id: 'classify.result',
    phase: 'EXECUTION',
    description: 'stub',
    modelTier: 2,
    inputSchema: z.unknown(),
    outputSchema: z.record(z.string(), z.unknown()),
    allowedTools: [],
    systemPrompt: () => '',
    userPrompt: () => '',
    confidenceFn: () => 0.8,
  },
};

let storage: Storage;
let auditLogger: AuditLogger;

beforeEach(() => {
  storage = Storage.open(':memory:');
  auditLogger = new AuditLogger(storage.db);
});
afterEach(() => storage.close());

// Five failures with distinct errors, so none shares a model answer.
const WORDS = ['heading', 'price', 'basket', 'banner', 'footer'];
const failures = Array.from({ length: 5 }, (_, i) => ({
  id: `01TRCLASSIFYDEGRADE00000A${i}`,
  runId: RUN_ID,
  testName: `suite > failure ${i}`,
  testFile: 'tests/suite.spec.ts',
  status: 'failed' as const,
  durationMs: 100,
  errorMessage: `Error: the ${WORDS[i]} text did not match`,
  errorStack: null,
  classification: null,
}));

function seed(): void {
  const wf = ulid();
  storage.db
    .prepare(
      `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'run', '{}', 'completed', 'LITE', 'succeeded', ?, ?)`,
    )
    .run(wf, '2026-10-25T00:00:00Z', '2026-10-25T00:00:00Z');
  storage.db
    .prepare(
      `INSERT INTO runs (id, workflow_id, test_pattern, status, passed_count, failed_count,
         flaky_count, skipped_count, duration_ms, artifacts_path, started_at, finished_at)
       VALUES (?, ?, NULL, 'failed', 0, 5, 0, 0, 500, '/tmp/x', ?, ?)`,
    )
    .run(RUN_ID, wf, '2026-10-25T00:00:00Z', '2026-10-25T00:00:01Z');
  for (const f of failures) {
    storage.db
      .prepare(
        `INSERT INTO test_results (id, run_id, test_name, test_file, status, duration_ms, error_message, classification_json)
         VALUES (?, ?, ?, ?, 'failed', 100, ?, NULL)`,
      )
      .run(f.id, RUN_ID, f.testName, f.testFile, f.errorMessage);
  }
}

function orchestrator(
  llm: LlmClientLike,
  costCap: { maxCalls: number; maxUsdCents: number } | null,
): Orchestrator {
  return new Orchestrator({
    storage,
    auditLogger,
    llm,
    skills: registry,
    executionAdapter: {
      run: async () => ({
        runRow: {
          id: RUN_ID,
          workflowId: 'wf',
          testPattern: null,
          status: 'failed' as const,
          passedCount: 0,
          failedCount: 5,
          flakyCount: 0,
          skippedCount: 0,
          durationMs: 500,
          artifactsPath: '/tmp/x',
          startedAt: '2026-10-25T00:00:00Z',
          finishedAt: '2026-10-25T00:00:01Z',
        },
        testResults: failures,
        artifactsPath: '/tmp/x',
        report: {},
      }),
    } as never,
    costCap,
  });
}

function stopped(workflowId: string): { reason: string; unclassified: string[] } | undefined {
  const row = storage.db
    .prepare(
      `SELECT payload_json FROM audit_log WHERE workflow_id = ? AND skill_id = 'classify.result'
         AND json_extract(payload_json, '$.kind') = 'classification.stopped'`,
    )
    .get(workflowId) as { payload_json: string } | undefined;
  return row === undefined ? undefined : JSON.parse(row.payload_json);
}

const answer = {
  toolCalls: [
    {
      id: 't',
      name: 'submit',
      input: {
        classification: {
          category: 'real_failure',
          confidence: 0.9,
          reasoning: 'the value is wrong',
          suggestedAction: 'create_defect',
          signals: ['assertion'],
        },
        selfReportedConfidence: 0.9,
      },
    },
  ],
};

describe('classifying — stops cleanly when AI cannot be used', () => {
  it('makes exactly as many calls as the cap allows and keeps the run result', async () => {
    seed();
    const llm = new MockLlmClient();
    llm.enqueue(answer, answer, answer, answer, answer);
    const result = await orchestrator(llm, { maxCalls: 2, maxUsdCents: 10_000 }).runOnly({
      command: 'run',
      mode: 'TRUST',
      args: { noHeal: true, noDefect: true },
    });
    expect(result.status).toBe('succeeded');
    expect(llm.callCount()).toBe(2);
    const s = stopped(result.workflowId);
    expect(s?.reason).toMatch(/^cost cap reached: Stopped at the LLM call cap/);
    expect(s?.unclassified).toHaveLength(3);
  });

  it('continues without AI when the provider is unreachable', async () => {
    seed();
    let calls = 0;
    const unreachable: LlmClientLike = {
      call: async () => {
        calls += 1;
        throw new LlmError({
          code: 'qaira.llm.provider_unreachable',
          message: 'Could not reach OpenAI (api.openai.com): Connection error.',
        });
      },
    };
    const result = await orchestrator(unreachable, null).runOnly({
      command: 'run',
      mode: 'TRUST',
      args: {},
    });
    expect(result.status).toBe('succeeded');
    expect(calls).toBe(1);
    const s = stopped(result.workflowId);
    expect(s?.reason).toContain('AI unavailable: Could not reach OpenAI (api.openai.com)');
    expect(s?.unclassified).toHaveLength(5);
  });

  it('still fails the workflow for an error that is not an outage', async () => {
    seed();
    const broken: LlmClientLike = {
      call: async () => {
        throw new LlmError({ code: 'qaira.llm.api_key_rejected', message: 'API key rejected' });
      },
    };
    const result = await orchestrator(broken, null).runOnly({
      command: 'run',
      mode: 'TRUST',
      args: {},
    });
    expect(result.status).toBe('failed');
  });
});
