/**
 * Agent core ticket A5, third slice: run_tests, generate_tests and heal_test
 * drive the real `qaira run`, `test` and `fix` code in-process.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AuditLogger,
  executeToolCall,
  type PermissionRequest,
  Storage,
  ToolRegistry,
} from '@qaira/runtime';
import {
  generateValid,
  installPlaywrightTypeFixture,
  MockLlmClient,
} from '@qaira/runtime/test-helpers';
import { DesignWebOutput, RequirementsIntakeOutput, RiskScoreOutput, ulid } from '@qaira/shared';
import { createWorkflowTools } from '../../src/agent/workflow-tools.js';
import { runInit } from '../../src/commands/init.js';

let tmpDir: string;
let storage: Storage;
let sessionId: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-agent-tools-'));
  installPlaywrightTypeFixture(tmpDir);
  runInit({ cwd: tmpDir, nonInteractive: true, force: true });
  storage = Storage.open(path.join(tmpDir, '.qaira', 'workflows.db'), { skipMigrations: true });
  sessionId = ulid();
  storage.db
    .prepare(
      `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'agent', '{}', 'created', 'LITE', 'running', ?, ?)`,
    )
    .run(sessionId, '2026-10-26T00:00:00Z', '2026-10-26T00:00:00Z');
});
afterEach(() => {
  storage.close();
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** A Playwright stand-in that records one passing and one failing test, as the adapter does. */
function fakePlaywright() {
  return {
    run: async (o: { workflowId: string }) => {
      const runId = ulid();
      const at = '2026-10-26T01:00:00Z';
      storage.db
        .prepare(
          `INSERT INTO runs (id, workflow_id, test_pattern, status, passed_count, failed_count,
             flaky_count, skipped_count, duration_ms, artifacts_path, started_at, finished_at)
           VALUES (?, ?, NULL, 'failed', 1, 1, 0, 0, 900, '/tmp/x', ?, ?)`,
        )
        .run(runId, o.workflowId, at, at);
      const rows = [
        { id: ulid(), name: 'auth > login', status: 'passed', error: null },
        {
          id: ulid(),
          name: 'dashboard > greets the user',
          status: 'failed',
          error: 'Error: expect(locator).toHaveText(expected)\nExpected: "Hello, Ada"',
        },
      ];
      for (const r of rows) {
        storage.db
          .prepare(
            `INSERT INTO test_results (id, run_id, test_name, test_file, status, duration_ms, error_message, classification_json)
             VALUES (?, ?, ?, 'tests/app.spec.ts', ?, 100, ?, NULL)`,
          )
          .run(r.id, runId, r.name, r.status, r.error);
      }
      return {
        runRow: {
          id: runId,
          workflowId: o.workflowId,
          testPattern: null,
          status: 'failed' as const,
          passedCount: 1,
          failedCount: 1,
          flakyCount: 0,
          skippedCount: 0,
          durationMs: 900,
          artifactsPath: '/tmp/x',
          startedAt: at,
          finishedAt: at,
        },
        testResults: rows.map((r) => ({
          id: r.id,
          runId,
          testName: r.name,
          testFile: 'tests/app.spec.ts',
          status: r.status as 'passed' | 'failed',
          durationMs: 100,
          errorMessage: r.error,
          errorStack: null,
          classification: null,
        })),
        artifactsPath: '/tmp/x',
        report: {},
      };
    },
  };
}

async function call(name: string, input: unknown, llm = new MockLlmClient()) {
  const asked: PermissionRequest[] = [];
  const registry = new ToolRegistry();
  for (const t of createWorkflowTools({
    cwd: tmpDir,
    storage,
    llm,
    executionAdapter: fakePlaywright() as never,
  })) {
    registry.register(t);
  }
  const report = await executeToolCall({
    call: { id: 'c1', name, input },
    registry,
    broker: {
      decide: async (r) => {
        asked.push(r);
        return { allowed: true };
      },
    },
    ctx: {
      projectRoot: tmpDir,
      workflowId: sessionId,
      auditLogger: new AuditLogger(storage.db),
      signal: new AbortController().signal,
    },
  });
  return { report, asked, llm };
}

describe('tool inputs that reach a command line or the disk', () => {
  it('refuses a test pattern that looks like a Playwright option', async () => {
    for (const [tool, input] of [
      ['run_tests', { pattern: '--output=src' }],
      ['heal_test', { target: ' -x' }],
    ] as const) {
      const { report, asked } = await call(tool, input);
      expect(report.outcome).toBe('invalid_input');
      expect(asked).toEqual([]);
    }
  });

  it('reads an API spec only from inside the project, and names it in the prompt', async () => {
    const { report, asked } = await call('generate_tests', {
      description: 'orders API',
      type: 'api',
      apiSpec: '../outside.yaml',
    });
    expect(asked[0]?.summary).toContain('(from ../outside.yaml)');
    expect(report.outcome).toBe('error');
    expect(report.result.content).toMatch(/outside the project/u);
  });
});

describe('run_tests', () => {
  it('runs through qaira run and reports verdicts, result ids and fenced errors', async () => {
    const { report, asked, llm } = await call('run_tests', {});
    expect(asked[0]).toMatchObject({ permission: 'execute', summary: 'Run the test suite' });
    expect(llm.callCount()).toBe(0); // no classification, heal or defect
    expect(report.result.content).toMatch(/1 passed, 1 failed, 0 flaky, 0 blocked, 0 skipped/);
    expect(report.result.content).toMatch(/✗ dashboard > greets the user \[[0-9A-Z]{26}\]/);
    expect(report.result.content).toContain('<untrusted-content source="test-errors">');
    expect(report.result.childWorkflowIds).toHaveLength(1);
  });
});

describe('generate_tests', () => {
  it('generates through the qaira test pipeline and lists the files', async () => {
    const llm = new MockLlmClient();
    llm.enqueue({ fromSchema: RequirementsIntakeOutput });
    llm.enqueue({ fromSchema: RiskScoreOutput });
    llm.enqueue({ fromSchema: DesignWebOutput });
    llm.enqueue({
      toolCalls: [
        {
          id: 'write',
          name: 'submit',
          input: {
            files: [
              {
                path: 'tests/home/home.spec.ts',
                kind: 'spec',
                scenarioIds: ['S1'],
                contents:
                  "import { test, expect } from '@playwright/test';\n" +
                  "test('S1: home loads', async ({ page }) => {\n  await page.goto('/');\n" +
                  "  await expect(page.getByRole('heading')).toBeVisible();\n});\n",
              },
            ],
            importsRequired: [],
            qairaMdSuggestions: [],
            selfReportedConfidence: 0.95,
            reasoning: 'home page',
          },
        },
      ],
    });
    const { report, asked } = await call(
      'generate_tests',
      { description: 'the home page loads', type: 'web', scope: 'minimal' },
      llm,
    );
    expect(asked[0]).toMatchObject({ permission: 'write' });
    // The spec and its DesignSpec.json.
    expect(report.result.content).toMatch(/^Generated 2 file\(s\)/u);
    expect(report.result.content).toContain('tests/home/home.spec.ts');
    expect(existsSync(path.join(tmpDir, 'tests', 'home', 'home.spec.ts'))).toBe(true);
    expect(report.result.childWorkflowIds).toHaveLength(1);
    expect(report.result.pausedForReview).toBeUndefined();
  });

  it('marks a generation held at the LITE design review, and writes nothing', async () => {
    const llm = new MockLlmClient();
    llm.enqueue({ fromSchema: RequirementsIntakeOutput });
    llm.enqueue({ toolCalls: [{ id: 'risk', name: 'submit', input: highRisk() }] });
    llm.enqueue({ fromSchema: DesignWebOutput });
    const { report } = await call(
      'generate_tests',
      { description: 'sign in with a password', type: 'web', scope: 'minimal' },
      llm,
    );
    expect(report.result.content).toMatch(/^Paused for review \(workflow /u);
    expect(report.result.pausedForReview).toEqual(report.result.childWorkflowIds);
    expect(llm.allCalls()).toHaveLength(3);
  });
});

/** A risk score the LITE gate reviews (HIGH). */
function highRisk(): Record<string, unknown> {
  const risk = generateValid(RiskScoreOutput) as {
    perRequirement: Array<Record<string, unknown>>;
  } & Record<string, unknown>;
  return {
    ...risk,
    overallLevel: 'HIGH',
    perRequirement: risk.perRequirement.map((r) => ({ ...r, level: 'HIGH' })),
  };
}

describe('heal_test', () => {
  it('reports plainly when there is nothing to heal', async () => {
    const { report, asked } = await call('heal_test', {});
    expect(asked[0]).toMatchObject({
      permission: 'write',
      summary: 'Heal the most recent failure',
    });
    expect(report.result).toMatchObject({ isError: true });
    expect(report.result.content).toMatch(/^No heal/u);
  });
});
