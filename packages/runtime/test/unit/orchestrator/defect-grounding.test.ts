/**
 * Defect 19: defect triage gives defect.create grounded inputs (the failing
 * test's own steps and the assertion's values) and marks any report that
 * states facts it was not given.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ulid } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import { Orchestrator } from '../../../src/orchestrator/orchestrator.js';
import type { SkillRegistry } from '../../../src/orchestrator/state-handlers/types.js';
import { failureSignature } from '../../../src/orchestrator/state-handlers/handlers.js';
import { Storage } from '../../../src/storage/db.js';
import { MockLlmClient } from '../../../src/test-helpers/mock-llm-client.js';

const SPEC = `import { test, expect } from '@playwright/test';

test('dashboard shows greeting', async ({ page }) => {
  await page.goto('http://127.0.0.1:8765/dashboard.html');
  await expect(page.getByTestId('greeting')).toHaveText('Hello, Demo User');
});
`;
const ERROR =
  'Error: expect(locator).toHaveText(expected) failed\n\nLocator:  getByTestId(\'greeting\')\nExpected: "Hello, Demo User"\nReceived: "Hello, demo"\nTimeout:  5000ms\n';
const RUN_ID = '01RUNDEFECTGROUNDING00000A';
const FAILED = {
  id: '01TRDEFECTGROUNDING000000A',
  runId: RUN_ID,
  testName: 'auth.spec.ts > dashboard shows greeting',
  testFile: 'auth.spec.ts',
  status: 'failed' as const,
  durationMs: 900,
  errorMessage: ERROR,
  errorStack: null,
  classification: null,
};

function stub(id: string, phase: 'EXECUTION' | 'SPECIALIZED') {
  return {
    id,
    phase,
    description: 'stub',
    modelTier: 2 as const,
    inputSchema: z.unknown(),
    outputSchema: z.record(z.string(), z.unknown()),
    allowedTools: [],
    systemPrompt: () => '',
    // Echo the input so the test can read what the skill was given.
    userPrompt: (_ctx: unknown, input: unknown) => `INPUT ${JSON.stringify(input)}`,
    confidenceFn: () => 0.9,
  };
}
const registry: SkillRegistry = {
  'classify.result': stub('classify.result', 'EXECUTION'),
  'defect.create': stub('defect.create', 'SPECIALIZED'),
};

let cwd: string;
let storage: Storage;
let llm: MockLlmClient;

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'qaira-defect-ground-'));
  mkdirSync(path.join(cwd, 'tests'), { recursive: true });
  writeFileSync(path.join(cwd, 'tests', 'auth.spec.ts'), SPEC);
  storage = Storage.open(':memory:');
  llm = new MockLlmClient();
  const wf = ulid();
  storage.db
    .prepare(
      `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'run', '{}', 'running', 'LITE', 'running', ?, ?)`,
    )
    .run(wf, '2026-10-15T10:00:00Z', '2026-10-15T10:00:00Z');
  storage.db
    .prepare(
      `INSERT INTO runs (id, workflow_id, test_pattern, status, passed_count, failed_count,
         flaky_count, skipped_count, duration_ms, artifacts_path, started_at, finished_at)
       VALUES (?, ?, NULL, 'failed', 0, 1, 0, 0, 900, '/tmp/x', ?, ?)`,
    )
    .run(RUN_ID, wf, '2026-10-15T10:00:00Z', '2026-10-15T10:00:01Z');
  storage.db
    .prepare(
      `INSERT INTO test_results (id, run_id, test_name, test_file, status, duration_ms, error_message, classification_json)
       VALUES (?, ?, ?, ?, 'failed', 900, ?, NULL)`,
    )
    .run(FAILED.id, RUN_ID, FAILED.testName, FAILED.testFile, ERROR);
});
afterEach(() => {
  storage.close();
  rmSync(cwd, { recursive: true, force: true });
});

function enqueue(output: Record<string, unknown>): void {
  llm.enqueue({ toolCalls: [{ id: 't', name: 'submit', input: output }] });
}

async function triage(
  body: string,
  extraArgs: Record<string, unknown> = {},
): Promise<{
  defectInput: { context: Record<string, unknown> };
  stored: { defect: { body: string; labels: string[] } };
  ungrounded: Array<Record<string, unknown>>;
}> {
  enqueue({
    classification: {
      category: 'real_failure',
      confidence: 0.9,
      reasoning: 'The user should be redirected to /dashboard with a session cookie set.',
      suggestedAction: 'create_defect',
      signals: ['assertion'],
    },
    selfReportedConfidence: 0.9,
  });
  enqueue({
    defect: {
      title: '[HIGH] Dashboard greeting shows "Hello, demo" instead of "Hello, Demo User"',
      body,
      labels: ['qaira', 'auto-filed'],
      severity: 'high',
    },
    filed: { target: 'stdout', success: true },
    selfReportedConfidence: 0.9,
  });
  const auditLogger = new AuditLogger(storage.db);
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
          durationMs: 900,
          artifactsPath: '/tmp/x',
          startedAt: '2026-10-15T10:00:00Z',
          finishedAt: '2026-10-15T10:00:01Z',
        },
        testResults: [FAILED],
        artifactsPath: '/tmp/x',
        report: {},
      }),
    } as never,
    costCap: null,
  });
  const quiet = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  let workflowId: string;
  try {
    workflowId = (
      await orch.runOnly({
        command: 'run',
        mode: 'TRUST',
        args: { cwd, testDir: 'tests', ...extraArgs },
      })
    ).workflowId;
  } finally {
    quiet.mockRestore();
  }
  const prompt = llm
    .allCalls()
    .map((c) => c.opts.userPrompt)
    .find((p) => p.includes('"source":"test_failure"'))!;
  const entries = auditLogger.listEntries({ workflowId });
  const stored = entries.find(
    (e) =>
      e.event === 'artifact.created' &&
      e.skillId === 'defect.create' &&
      (e.payload as Record<string, unknown>)['scope'] === 'defect_triage',
  )!.payload as { output: { defect: { body: string; labels: string[] } } };
  return {
    defectInput: JSON.parse(prompt.slice('INPUT '.length)) as { context: Record<string, unknown> },
    stored: stored.output,
    ungrounded: entries
      .map((e) => e.payload as Record<string, unknown>)
      .filter((p) => p['kind'] === 'defect_triage.defect_ungrounded'),
  };
}

const GROUNDED_BODY = [
  '## Summary',
  'The dashboard greeting shows the wrong name.',
  '',
  '## Steps to Reproduce',
  '1. Open http://127.0.0.1:8765/dashboard.html',
  `2. Check that getByTestId('greeting') has text "Hello, Demo User"`,
  '',
  '## Expected Behavior',
  `getByTestId('greeting') has text "Hello, Demo User"`,
  '',
  '## Actual Behavior',
  `getByTestId('greeting') has text "Hello, demo"`,
].join('\n');

describe('defect triage — grounded defect reports', () => {
  it('derives steps from the test and expected/actual from the assertion', async () => {
    const { defectInput } = await triage(GROUNDED_BODY);
    const ctx = defectInput.context;
    expect(ctx['reproSteps']).toEqual([
      'Open http://127.0.0.1:8765/dashboard.html',
      `Check that getByTestId('greeting') has text "Hello, Demo User"`,
    ]);
    expect(ctx['testSource']).toContain("toHaveText('Hello, Demo User')");
    expect(ctx['assertion']).toMatchObject({
      expected: '"Hello, Demo User"',
      received: '"Hello, demo"',
    });
    expect(ctx['expectedBehavior']).toContain('"Hello, Demo User"');
    expect(ctx['actualBehavior']).toContain('"Hello, demo"');
    // The classifier's prose is not a source of facts.
    expect(JSON.stringify(ctx)).not.toContain('session cookie');
  });

  it('files a grounded report unchanged', async () => {
    const { stored, ungrounded } = await triage(GROUNDED_BODY);
    expect(stored.defect.body).not.toContain('## Needs review');
    expect(stored.defect.labels).not.toContain('needs-review');
    expect(ungrounded).toEqual([]);
  });

  it('marks a report with invented facts for review and audits them', async () => {
    const invented = GROUNDED_BODY.replace(
      '1. Open',
      '1. Log in with demo user credentials (username: demo / Demo User)\n2. Open',
    ).replace(
      `## Expected Behavior\n`,
      `## Expected Behavior\nRedirect to /dashboard; the session cookie should be set and the user's full name should be visible in the nav.\n`,
    );
    const { stored, ungrounded } = await triage(invented);
    expect(stored.defect.body).toContain('## Needs review');
    expect(stored.defect.body).toContain('`/dashboard`');
    expect(stored.defect.labels).toContain('needs-review');
    expect(ungrounded).toHaveLength(1);
    const values = (ungrounded[0]!['findings'] as Array<{ value: string }>).map((f) => f.value);
    expect(values).toContain('Log in with demo user credentials (username: demo / Demo User)');
    expect(values).toContain('/dashboard');
  });
});

// Live test: a wrong expectation in a brand-new test was filed as a HIGH
// "regression". A test with no pass on record is seeded at medium and
// labelled new-test.
describe('defect triage — a test that has never passed', () => {
  it('seeds severity medium and labels the report new-test', async () => {
    const { defectInput, stored } = await triage(GROUNDED_BODY);
    expect(defectInput.context['severity']).toBe('medium');
    expect(stored.defect.labels).toContain('new-test');
    expect(stored.defect.labels).not.toContain('regression');
  });
});

// OpenAI live run (O4): the "has it ever passed" check was scoped to the
// current base URL, so a test that passed on staging was filed as new-test on
// local. Environment scoping belongs to the flaky rule only.
describe('defect triage — a test that passed on another environment', () => {
  it('is not labelled new-test', async () => {
    const otherWf = ulid();
    storage.db
      .prepare(
        `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
         VALUES (?, 'run', '{"baseUrl":"https://staging.example"}', 'done', 'LITE', 'succeeded', ?, ?)`,
      )
      .run(otherWf, '2026-10-14T10:00:00Z', '2026-10-14T10:00:00Z');
    storage.db
      .prepare(
        `INSERT INTO runs (id, workflow_id, test_pattern, status, passed_count, failed_count,
           flaky_count, skipped_count, duration_ms, artifacts_path, started_at, finished_at)
         VALUES ('01RUNSTAGINGPASS0000000000', ?, NULL, 'passed', 1, 0, 0, 0, 900, '/tmp/y', ?, ?)`,
      )
      .run(otherWf, '2026-10-14T10:00:00Z', '2026-10-14T10:00:01Z');
    storage.db
      .prepare(
        `INSERT INTO test_results (id, run_id, test_name, test_file, status, duration_ms, error_message, classification_json)
         VALUES ('01TRSTAGINGPASS00000000000', '01RUNSTAGINGPASS0000000000', ?, ?, 'passed', 900, NULL, NULL)`,
      )
      .run(FAILED.testName, FAILED.testFile);
    const { defectInput, stored } = await triage(GROUNDED_BODY, {
      baseUrl: 'http://127.0.0.1:8765',
    });
    expect(stored.defect.labels).not.toContain('new-test');
    expect(defectInput.context['severity']).not.toBe('medium');
  });
});

// Maintainer decision (2026-10-17): a failure already filed to an external
// tracker by an earlier run is not filed again (OpenAI live run: every run
// re-filed the same defect). stdout keeps printing every run.
describe('defect triage — a failure already filed by an earlier run', () => {
  async function runWith(defectTarget: string): Promise<{
    defectCalls: number;
    kinds: string[];
    payloads: Array<Record<string, unknown>>;
  }> {
    const earlier = ulid();
    const auditLogger = new AuditLogger(storage.db);
    storage.db
      .prepare(
        `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
         VALUES (?, 'run', '{}', 'completed', 'LITE', 'succeeded', ?, ?)`,
      )
      .run(earlier, '2026-10-14T10:00:00Z', '2026-10-14T10:00:00Z');
    auditLogger.append({
      workflowId: earlier,
      phase: 'SPECIALIZED',
      skillId: 'defect.create',
      event: 'skill.completed',
      payload: {
        kind: 'defect_triage.defect_filed',
        testName: FAILED.testName,
        signature: failureSignature(FAILED as never),
        targetKey: `${defectTarget}|acme/app|`,
        target: defectTarget,
        url: 'https://github.com/acme/app/issues/7',
        id: '7',
      },
      actor: 'system',
    });
    llm.enqueue({
      toolCalls: [
        {
          id: 't',
          name: 'submit',
          input: {
            classification: {
              category: 'real_failure',
              confidence: 0.9,
              reasoning: 'r',
              suggestedAction: 'create_defect',
              signals: ['assertion'],
            },
            selfReportedConfidence: 0.9,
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
            durationMs: 900,
            artifactsPath: '/tmp/x',
            startedAt: '2026-10-15T10:00:00Z',
            finishedAt: '2026-10-15T10:00:01Z',
          },
          testResults: [FAILED],
          artifactsPath: '/tmp/x',
          report: {},
        }),
      } as never,
      costCap: null,
    });
    const quiet = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    let workflowId: string;
    try {
      workflowId = (
        await orch.runOnly({
          command: 'run',
          mode: 'TRUST',
          args: { cwd, testDir: 'tests', defectTarget, defectRepo: 'acme/app' },
        })
      ).workflowId;
    } finally {
      quiet.mockRestore();
    }
    const payloads = auditLogger
      .listEntries({ workflowId })
      .filter((e) => e.skillId === 'defect.create')
      .map((e) => e.payload as Record<string, unknown>);
    return {
      defectCalls: llm
        .allCalls()
        .filter((c) => c.opts.userPrompt.includes('"source":"test_failure"')).length,
      kinds: payloads.map((p) => String(p['kind'])),
      payloads,
    };
  }

  it('does not file it again, and names the earlier report', async () => {
    const { defectCalls, kinds, payloads } = await runWith('github');
    expect(defectCalls).toBe(0);
    expect(kinds).toContain('defect_triage.defect_already_filed');
    expect(kinds).not.toContain('defect_triage.defect_filed');
    expect(payloads.find((p) => p['kind'] === 'defect_triage.defect_already_filed')).toMatchObject({
      url: 'https://github.com/acme/app/issues/7',
    });
  });
});
