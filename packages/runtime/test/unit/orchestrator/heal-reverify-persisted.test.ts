/**
 * Benchmark finding (2026-10-17): with an adapter that persists its runs (as
 * the real Playwright adapter does), an applied heal never re-ran. `running`
 * took the first, failing run for a crash leftover and went straight back to
 * classifying, looping until the 100-step guard failed the workflow.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { ulid } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import { Orchestrator } from '../../../src/orchestrator/orchestrator.js';
import type { Skill } from '../../../src/skills/types.js';
import { Storage } from '../../../src/storage/db.js';
import { MockLlmClient } from '../../../src/test-helpers/mock-llm-client.js';
import { installPlaywrightTypeFixture } from '../../../src/test-helpers/generated-tests.js';

function stub(id: string, phase: Skill<unknown, unknown>['phase']): Skill<unknown, unknown> {
  return {
    id,
    phase,
    description: `stub for ${id}`,
    modelTier: 2,
    inputSchema: z.unknown() as never,
    outputSchema: z.record(z.string(), z.unknown()) as never,
    allowedTools: [],
    systemPrompt: () => 's',
    userPrompt: () => 'u',
    confidenceFn: () => 0.95,
  };
}

let storage: Storage;
let cwd: string;
beforeEach(() => {
  storage = Storage.open(':memory:');
  cwd = mkdtempSync(path.join(tmpdir(), 'qaira-heal-persist-'));
  installPlaywrightTypeFixture(cwd);
  mkdirSync(path.join(cwd, 'tests'), { recursive: true });
  writeFileSync(
    path.join(cwd, 'tests', 'auth.spec.ts'),
    [
      "import { test, expect } from '@playwright/test';",
      "test('login', async ({ page }) => {",
      "  await page.getByTestId('login-btn').click();",
      '});',
      '',
    ].join('\n'),
  );
});
afterEach(() => {
  storage.close();
  rmSync(cwd, { recursive: true, force: true });
});

/** Fails the first run and passes the second, persisting both like the real adapter. */
function persistingFailThenPass() {
  let calls = 0;
  return {
    calls: () => calls,
    adapter: {
      run: async (opts: { workflowId: string }) => {
        calls += 1;
        const failed = calls === 1;
        const runId = ulid();
        const at = new Date().toISOString();
        storage.db
          .prepare(
            `INSERT INTO runs (id, workflow_id, test_pattern, status, passed_count, failed_count,
               flaky_count, skipped_count, duration_ms, artifacts_path, started_at, finished_at)
             VALUES (?, ?, NULL, ?, ?, ?, 0, 0, 10, '/tmp/x', ?, ?)`,
          )
          .run(
            runId,
            opts.workflowId,
            failed ? 'failed' : 'passed',
            failed ? 0 : 1,
            failed ? 1 : 0,
            at,
            at,
          );
        const tr = {
          id: ulid(),
          runId,
          testName: 'auth.spec.ts > login',
          testFile: 'auth.spec.ts',
          status: failed ? ('failed' as const) : ('passed' as const),
          durationMs: 10,
          errorMessage: failed
            ? "TimeoutError: locator.click: Timeout 3000ms exceeded.\nCall log:\n  - waiting for getByTestId('login-btn')"
            : null,
          errorStack: null,
          classification: null,
        };
        storage.db
          .prepare(
            `INSERT INTO test_results (id, run_id, test_name, test_file, status, duration_ms, error_message, classification_json)
             VALUES (?, ?, ?, ?, ?, 10, ?, NULL)`,
          )
          .run(tr.id, runId, tr.testName, tr.testFile, tr.status, tr.errorMessage);
        return {
          runRow: {
            id: runId,
            workflowId: opts.workflowId,
            testPattern: null,
            status: tr.status,
            passedCount: failed ? 0 : 1,
            failedCount: failed ? 1 : 0,
            flakyCount: 0,
            skippedCount: 0,
            durationMs: 10,
            artifactsPath: '/tmp/x',
            startedAt: at,
            finishedAt: at,
          },
          testResults: [tr],
          artifactsPath: '/tmp/x',
          report: {},
        };
      },
    },
  };
}

describe('healing re-verification with a persisting adapter', () => {
  it('re-runs the healed test once and finishes verified', async () => {
    const llm = new MockLlmClient();
    const submit = (input: Record<string, unknown>) =>
      llm.enqueue({ toolCalls: [{ id: ulid(), name: 'submit', input }] });
    submit({
      classification: {
        category: 'locator_broken',
        confidence: 0.9,
        reasoning: 'r',
        suggestedAction: 'heal_locator',
        signals: ['s'],
      },
      selfReportedConfidence: 0.9,
    });
    submit({
      fix: {
        oldLocator: "page.getByTestId('login-btn')",
        newLocator: "page.getByRole('button', { name: /sign in/i })",
        fixKind: 'selector_updated',
        confidence: 0.95,
        reasoning: 'r',
        candidatesConsidered: [],
      },
      patchPreview: '',
      applyRecommendation: 'auto_apply',
      selfReportedConfidence: 0.95,
    });
    const run = persistingFailThenPass();
    const auditLogger = new AuditLogger(storage.db);
    const orch = new Orchestrator({
      storage,
      auditLogger,
      llm,
      skills: {
        'classify.result': stub('classify.result', 'EXECUTION'),
        'heal.locator': stub('heal.locator', 'EXECUTION'),
      },
      executionAdapter: run.adapter as never,
      capturePageSnapshot: async () => ({
        url: 'http://localhost/',
        html: '<button>Sign in</button>',
      }),
      costCap: null,
    });
    const result = await orch.runOnly({
      command: 'run',
      mode: 'TRUST',
      args: { baseUrl: 'http://localhost/', cwd },
    });
    expect(run.calls()).toBe(2);
    expect(result.status).toBe('succeeded');
    const kinds = auditLogger
      .listEntries({ workflowId: result.workflowId })
      .map((e) => (e.payload as Record<string, unknown>)['kind']);
    expect(kinds).toContain('heal.heal_verified');
  });
});
