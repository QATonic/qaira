/**
 * Defect 18: the classifying state enforces the deterministic classification
 * rules on the model's answer and audits every override.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ulid } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import { Orchestrator } from '../../../src/orchestrator/orchestrator.js';
import type { SkillRegistry } from '../../../src/orchestrator/state-handlers/types.js';
import { Storage } from '../../../src/storage/db.js';
import { MockLlmClient } from '../../../src/test-helpers/mock-llm-client.js';

const RUN_ID = '01RUNCLASSIFYRULES000000AA';
const FAILED = {
  id: '01TRCLASSIFYRULES000000AAA',
  runId: RUN_ID,
  testName: 'auth > login button submits credentials',
  testFile: 'tests/auth.spec.ts',
  status: 'failed' as const,
  durationMs: 3200,
  errorMessage:
    "TimeoutError: locator.click: Timeout 3000ms exceeded.\nCall log:\n  - waiting for locator('#login-button')\n",
  errorStack: null,
  classification: null,
};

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
let llm: MockLlmClient;

beforeEach(() => {
  storage = Storage.open(':memory:');
  auditLogger = new AuditLogger(storage.db);
  llm = new MockLlmClient();
});
afterEach(() => storage.close());

function insertRun(runId: string, startedAt: string, status: string, trId: string): void {
  const wf = ulid();
  storage.db
    .prepare(
      `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'run', '{}', 'completed', 'LITE', 'succeeded', ?, ?)`,
    )
    .run(wf, startedAt, startedAt);
  storage.db
    .prepare(
      `INSERT INTO runs (id, workflow_id, test_pattern, status, passed_count, failed_count,
         flaky_count, skipped_count, duration_ms, artifacts_path, started_at, finished_at)
       VALUES (?, ?, NULL, ?, 0, 1, 0, 0, 1000, '/tmp/x', ?, ?)`,
    )
    .run(runId, wf, status, startedAt, startedAt);
  storage.db
    .prepare(
      `INSERT INTO test_results (id, run_id, test_name, test_file, status, duration_ms, error_message, classification_json)
       VALUES (?, ?, ?, ?, ?, 1000, ?, NULL)`,
    )
    .run(trId, runId, FAILED.testName, FAILED.testFile, status, FAILED.errorMessage);
}

async function classifyWithModelSaying(category: string): Promise<{
  stored: { category: string; suggestedAction: string; confidence: number; reasoning: string };
  ruleAudits: Array<Record<string, unknown>>;
}> {
  insertRun(RUN_ID, '2026-10-15T10:00:00Z', 'failed', FAILED.id);
  llm.enqueue({
    toolCalls: [
      {
        id: 't',
        name: 'submit',
        input: {
          classification: {
            category,
            confidence: 0.82,
            reasoning: 'timeout waiting for element suggests a race',
            suggestedAction: 'retry',
            signals: ['timeout'],
          },
          selfReportedConfidence: 0.82,
        },
      },
    ],
  });
  const orch = new Orchestrator({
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
          failedCount: 1,
          flakyCount: 0,
          skippedCount: 0,
          durationMs: 3200,
          artifactsPath: '/tmp/x',
          startedAt: '2026-10-15T10:00:00Z',
          finishedAt: '2026-10-15T10:00:04Z',
        },
        testResults: [FAILED],
        artifactsPath: '/tmp/x',
        report: {},
      }),
    } as never,
    costCap: null,
  });
  const result = await orch.runOnly({
    command: 'run',
    mode: 'TRUST',
    args: { noHeal: true, noDefect: true },
  });
  const row = storage.db
    .prepare('SELECT classification_json FROM test_results WHERE id = ?')
    .get(FAILED.id) as { classification_json: string };
  const stored = (JSON.parse(row.classification_json) as { classification: never }).classification;
  const ruleAudits = (
    storage.db
      .prepare(
        "SELECT payload_json FROM audit_log WHERE workflow_id = ? AND skill_id = 'classify.result'",
      )
      .all(result.workflowId) as Array<{ payload_json: string }>
  )
    .map((r) => JSON.parse(r.payload_json) as Record<string, unknown>)
    .filter((p) => p['kind'] === 'classify.rule_applied');
  return { stored, ruleAudits };
}

describe('classifying — deterministic classification rules', () => {
  it('a never-passing 0-element locator failure the model calls "flaky" is stored as locator_broken', async () => {
    insertRun('01RUNOLDER0000000000000AAA', '2026-10-14T10:00:00Z', 'failed', ulid());
    const { stored, ruleAudits } = await classifyWithModelSaying('flaky');
    expect(stored.category).toBe('locator_broken');
    expect(stored.suggestedAction).toBe('heal_locator');
    expect(stored.reasoning).toContain('flaky_requires_variance');
    expect(ruleAudits).toEqual([
      expect.objectContaining({
        kind: 'classify.rule_applied',
        testName: FAILED.testName,
        rule: 'flaky_requires_variance',
        effect: 'overridden',
        from: 'flaky',
        to: 'locator_broken',
      }),
    ]);
  });

  it('keeps "flaky" when the test passed in an earlier run', async () => {
    insertRun('01RUNOLDER0000000000000AAA', '2026-10-14T10:00:00Z', 'passed', ulid());
    const { stored, ruleAudits } = await classifyWithModelSaying('flaky');
    expect(stored.category).toBe('flaky');
    expect(ruleAudits).toEqual([]);
  });
});

// OpenAI live run (O13): identical failures were classified one by one, at a
// model call each, and came back with different labels.
describe('classifying — identical failures', () => {
  it('classifies a group of identical failures once and labels every member', async () => {
    insertRun(RUN_ID, '2026-10-15T10:00:00Z', 'failed', FAILED.id);
    const second = { ...FAILED, id: '01TRCLASSIFYRULES000000BBB', testName: 'auth > second' };
    storage.db
      .prepare(
        `INSERT INTO test_results (id, run_id, test_name, test_file, status, duration_ms, error_message, classification_json)
         VALUES (?, ?, ?, ?, 'failed', 1000, ?, NULL)`,
      )
      .run(second.id, RUN_ID, second.testName, second.testFile, second.errorMessage);
    llm.enqueue({
      toolCalls: [
        {
          id: 't',
          name: 'submit',
          input: {
            classification: {
              category: 'locator_broken',
              confidence: 0.82,
              reasoning: 'the login button locator matches nothing',
              suggestedAction: 'heal_locator',
              signals: ['locator'],
            },
            selfReportedConfidence: 0.82,
          },
        },
      ],
    });
    const orch = new Orchestrator({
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
            failedCount: 2,
            flakyCount: 0,
            skippedCount: 0,
            durationMs: 3200,
            artifactsPath: '/tmp/x',
            startedAt: '2026-10-15T10:00:00Z',
            finishedAt: '2026-10-15T10:00:04Z',
          },
          testResults: [FAILED, second],
          artifactsPath: '/tmp/x',
          report: {},
        }),
      } as never,
      costCap: null,
    });
    const result = await orch.runOnly({
      command: 'run',
      mode: 'TRUST',
      args: { noHeal: true, noDefect: true },
    });
    const invoked = storage.db
      .prepare(
        "SELECT COUNT(*) AS n FROM audit_log WHERE workflow_id = ? AND skill_id = 'classify.result' AND event = 'skill.invoked'",
      )
      .get(result.workflowId) as { n: number };
    expect(invoked.n).toBe(1);
    for (const id of [FAILED.id, second.id]) {
      const row = storage.db
        .prepare('SELECT classification_json FROM test_results WHERE id = ?')
        .get(id) as { classification_json: string | null };
      expect(JSON.parse(row.classification_json ?? 'null')).toMatchObject({
        classification: { category: 'locator_broken' },
      });
    }
  });
});

// OpenAI live run (Q5/O14): the classifier never saw the page the test was on,
// so a test that landed on a 404 page was filed as a real failure.
describe('classifying — the page at failure', () => {
  it('passes the failure-time page snapshot to the classifier', async () => {
    insertRun(RUN_ID, '2026-10-15T10:00:00Z', 'failed', FAILED.id);
    llm.enqueue({
      toolCalls: [
        {
          id: 't',
          name: 'submit',
          input: {
            classification: {
              category: 'environmental',
              confidence: 0.8,
              reasoning: 'the test was on a 404 page',
              suggestedAction: 'investigate',
              signals: ['404'],
            },
            selfReportedConfidence: 0.8,
          },
        },
      ],
    });
    const orch = new Orchestrator({
      storage,
      auditLogger,
      llm,
      skills: {
        'classify.result': {
          ...registry['classify.result']!,
          userPrompt: (_ctx: unknown, input: unknown) => JSON.stringify(input),
        } as never,
      },
      executionAdapter: {
        run: async () => ({
          runRow: {
            id: RUN_ID,
            workflowId: 'wf',
            testPattern: null,
            status: 'failed' as const,
            passedCount: 0,
            failedCount: 1,
            flakyCount: 0,
            skippedCount: 0,
            durationMs: 3200,
            artifactsPath: '/tmp/x',
            startedAt: '2026-10-15T10:00:00Z',
            finishedAt: '2026-10-15T10:00:04Z',
          },
          testResults: [FAILED],
          artifactsPath: '/tmp/x',
          report: {},
          failurePages: { [FAILED.id]: '- heading "404 Not Found"' },
        }),
      } as never,
      costCap: null,
    });
    await orch.runOnly({ command: 'run', mode: 'TRUST', args: { noHeal: true, noDefect: true } });
    expect(llm.allCalls()[0]!.opts.userPrompt).toContain('404 Not Found');
  });
});
