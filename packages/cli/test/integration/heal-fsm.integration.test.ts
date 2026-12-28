/**
 * Integration: the orchestrator-driven heal cycle, end to end through
 * the `qaira run` command.
 *
 *   running (stub adapter → 1 failed test)
 *     → classifying (REAL classify.result skill + MockLlm → heal_locator)
 *     → healing     (REAL heal.locator skill + MockLlm → a fix)
 *     → applyLocatorFix patches the real spec file
 *     → re-verify run (adapter passes the 2nd time) → completed
 *
 * Unlike healing-cycle.integration.test.ts (which exercises the
 * heal.locator → applyLocatorFix pair in isolation), this drives the
 * whole FSM via runRun with the real skill registry, so it catches
 * wiring regressions between the CLI command, the classifier, and the
 * healing handler.
 */
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditLogger, Storage } from '@qaira/runtime';
import { installPlaywrightTypeFixture, MockLlmClient } from '@qaira/runtime/test-helpers';
import { runInit } from '../../src/commands/init.js';
import { runRun } from '../../src/commands/run.js';
import { ExitCode } from '../../src/exit-codes.js';

let tmpDir: string;
let storage: Storage;

const FAILED_TR = {
  id: '01HEALINT_FAIL',
  runId: '01HEALINT_RUN',
  testName: 'auth > submit',
  testFile: 'login.spec.ts', // report-relative (no tests/ prefix), as Playwright emits
  status: 'failed' as const,
  durationMs: 900,
  errorMessage: "waiting for getByTestId('login-btn')",
  classification: null,
};

/** Adapter: fail first run, pass the re-verify run. */
function failThenPass() {
  let n = 0;
  return {
    run: async () => {
      n += 1;
      const failed = n === 1;
      return {
        runRow: {
          id: `${FAILED_TR.runId}-${n}`,
          workflowId: 'wf',
          testPattern: null,
          status: failed ? ('failed' as const) : ('passed' as const),
          passedCount: failed ? 0 : 1,
          failedCount: failed ? 1 : 0,
          flakyCount: 0,
          skippedCount: 0,
          durationMs: 900,
          artifactsPath: '/tmp/x',
          startedAt: '2026-05-06T00:00:00Z',
          finishedAt: '2026-05-06T00:00:01Z',
        },
        // Like real Playwright, the re-run reports the healed test's own result.
        testResults: failed
          ? [FAILED_TR]
          : [{ ...FAILED_TR, status: 'passed' as const, errorMessage: null }],
        artifactsPath: '/tmp/x',
        report: {},
      };
    },
  };
}

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-heal-fsm-'));
  runInit({ cwd: tmpDir, nonInteractive: true, force: true });
  storage = Storage.open(path.join(tmpDir, '.qaira', 'workflows.db'), { skipMigrations: true });
  // Seed the runs + test_results rows the (stubbed) adapter would write.
  const wfSeed = '01HEALINT_WF';
  storage.db
    .prepare(
      `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'run', '{}', 'running', 'TRUST', 'running', ?, ?)`,
    )
    .run(wfSeed, '2026-05-06T00:00:00Z', '2026-05-06T00:00:00Z');
  storage.db
    .prepare(
      `INSERT INTO runs (id, workflow_id, test_pattern, status, passed_count, failed_count,
         flaky_count, skipped_count, duration_ms, artifacts_path, started_at, finished_at)
       VALUES (?, ?, NULL, 'failed', 0, 1, 0, 0, 900, '/tmp/x', ?, ?)`,
    )
    .run(FAILED_TR.runId, wfSeed, '2026-05-06T00:00:00Z', '2026-05-06T00:00:01Z');
  storage.db
    .prepare(
      `INSERT INTO test_results (id, run_id, test_name, test_file, status, duration_ms,
         error_message, classification_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
    )
    .run(
      FAILED_TR.id,
      FAILED_TR.runId,
      FAILED_TR.testName,
      FAILED_TR.testFile,
      FAILED_TR.status,
      FAILED_TR.durationMs,
      FAILED_TR.errorMessage,
    );
});

afterEach(() => {
  storage.close();
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('integration: orchestrator heal cycle via qaira run', () => {
  it('run → classify(heal_locator) → heal → applies the fix → re-verify passes', async () => {
    installPlaywrightTypeFixture(tmpDir);
    // The failing test lives under tests/ (resolveTestFile must find it).
    const specPath = path.join(tmpDir, 'tests', 'login.spec.ts');
    mkdirSync(path.dirname(specPath), { recursive: true });
    writeFileSync(
      specPath,
      [
        "import { test } from '@playwright/test';",
        "test('auth > submit', async ({ page }) => {",
        "  await page.getByTestId('login-btn').click();",
        '});',
        '',
      ].join('\n'),
      'utf-8',
    );
    // app.baseUrl is required so the healing state captures the page.
    appendFileSync(
      path.join(tmpDir, '.qaira', 'config.yaml'),
      '\napp:\n  baseUrl: http://localhost/login\n',
    );

    const llm = new MockLlmClient();
    // REAL classify.result → heal_locator.
    llm.enqueue({
      toolCalls: [
        {
          id: 'c1',
          name: 'submit',
          input: {
            classification: {
              category: 'locator_broken',
              confidence: 0.92,
              reasoning: 'data-testid login-btn no longer exists',
              suggestedAction: 'heal_locator',
              signals: ['element not found'],
            },
            selfReportedConfidence: 0.92,
          },
        },
      ],
    });
    // REAL heal.locator → a confident auto_apply fix.
    llm.enqueue({
      toolCalls: [
        {
          id: 'h1',
          name: 'submit',
          input: {
            fix: {
              oldLocator: "page.getByTestId('login-btn')",
              newLocator: "page.getByRole('button', { name: /sign in/i })",
              fixKind: 'selector_updated',
              confidence: 0.95,
              reasoning: 'role selector is more resilient',
              candidatesConsidered: [],
            },
            patchPreview: '',
            applyRecommendation: 'auto_apply',
            selfReportedConfidence: 0.95,
          },
        },
      ],
    });

    const result = await runRun({
      cwd: tmpDir,
      mode: 'TRUST',
      llm,
      storage,

      executionAdapter: failThenPass() as any,
      // Inject a page snapshot containing the new locator's salient token.
      capturePageSnapshot: async () => ({
        url: 'http://localhost/login',
        html: '<button>Sign in</button>',
      }),
    });

    // The FSM took the heal path and looped back to re-verify.
    const transitions = (
      storage.db
        .prepare(
          "SELECT payload_json FROM audit_log WHERE workflow_id = ? AND event = 'workflow.state_changed' ORDER BY id",
        )
        .all(result.workflowId) as Array<{ payload_json: string }>
    ).map((r) => {
      const p = JSON.parse(r.payload_json) as { from: string; to: string };
      return `${p.from}->${p.to}`;
    });
    expect(transitions).toContain('classifying->healing');
    expect(transitions).toContain('healing->running');

    // The fix was actually applied to the file.
    const patched = readFileSync(specPath, 'utf-8');
    expect(patched).not.toContain("getByTestId('login-btn')");
    expect(patched).toContain("getByRole('button'");

    // Re-verify run passed → SUCCESS.
    expect(result.exitCode).toBe(ExitCode.SUCCESS);

    // Audit chain still verifies after the multi-cycle workflow.
    expect(new AuditLogger(storage.db).verifyChain({ workflowId: result.workflowId }).valid).toBe(
      true,
    );
  });
});
