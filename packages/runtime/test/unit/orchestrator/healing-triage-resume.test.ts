/**
 * Tests for the W5-T1 / W8-T3 wiring (healing + defect_triage FSM
 * states) and the blocked-resume guard. Mirrors the harness in
 * orchestrator.test.ts: in-memory SQLite + MockLlmClient + stub skills.
 *
 * The classifying handler routes to healing (suggestedAction
 * 'heal_locator') or defect_triage ('create_defect'); these tests drive
 * a stub Playwright adapter that returns a single failed test, seed the
 * matching test_results row, and assert the FSM reaches the right
 * remediation state.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { ulid } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import {
  completeHealingEvidence,
  findPreparedHealingEvidence,
  prepareHealingEvidence,
  recordHealingEvidence,
} from '../../../src/healing/evidence-manifest.js';
import { Orchestrator } from '../../../src/orchestrator/orchestrator.js';
import type { SkillRegistry } from '../../../src/orchestrator/state-handlers/index.js';
import type { CapturePageSnapshotFn } from '../../../src/orchestrator/state-handlers/types.js';
import type { Skill } from '../../../src/skills/types.js';
import { Storage } from '../../../src/storage/db.js';
import { MockLlmClient } from '../../../src/test-helpers/mock-llm-client.js';
import { installPlaywrightTypeFixture } from '../../../src/test-helpers/generated-tests.js';

function makeStubSkill(
  id: string,
  phase: Skill<unknown, unknown>['phase'],
): Skill<unknown, unknown> {
  return {
    id,
    phase,
    description: `stub for ${id}`,
    modelTier: 2,
    inputSchema: z.unknown() as unknown as Skill<unknown, unknown>['inputSchema'],
    outputSchema: z.record(z.string(), z.unknown()) as unknown as Skill<
      unknown,
      unknown
    >['outputSchema'],
    allowedTools: [],
    systemPrompt: () => 'stub system',
    userPrompt: () => 'stub user',
    confidenceFn: () => 0.9,
  };
}

function enqueueSubmit(llm: MockLlmClient, output: Record<string, unknown>): void {
  llm.enqueue({
    toolCalls: [
      { id: `t-${Math.random().toString(36).slice(2, 10)}`, name: 'submit', input: output },
    ],
  });
}

const FAILED_TR = {
  id: '01HEAL_FAIL',
  runId: '01HEAL_RUN',
  testName: 'auth > login button missing',
  testFile: 'tests/auth.spec.ts',
  status: 'failed' as const,
  durationMs: 1000,
  errorMessage: "waiting for getByTestId('login-btn')",
  classification: null,
};

/** Stub adapter returning one failed test the classifier then routes on. */
function failingAdapter() {
  return {
    run: async () => ({
      runRow: {
        id: FAILED_TR.runId,
        workflowId: 'wfX',
        testPattern: null,
        status: 'failed' as const,
        passedCount: 0,
        failedCount: 1,
        flakyCount: 0,
        skippedCount: 0,
        durationMs: 1000,
        artifactsPath: '/tmp/x',
        startedAt: '2026-05-06T00:00:00Z',
        finishedAt: '2026-05-06T00:00:01Z',
      },
      testResults: [FAILED_TR],
      artifactsPath: '/tmp/x',
      report: {},
    }),
  };
}

/**
 * Adapter that fails the first run, then passes on the re-run — models a
 * heal that fixed the locator. Used to exercise the healing → running
 * re-verify loop terminating cleanly at `completed`.
 */
function failThenPassAdapter() {
  let call = 0;
  return {
    run: async () => {
      call += 1;
      const failed = call === 1;
      return {
        runRow: {
          id: FAILED_TR.runId + '-' + call,
          workflowId: 'wfX',
          testPattern: null,
          status: failed ? ('failed' as const) : ('passed' as const),
          passedCount: failed ? 0 : 1,
          failedCount: failed ? 1 : 0,
          flakyCount: 0,
          skippedCount: 0,
          durationMs: 1000,
          artifactsPath: '/tmp/x',
          startedAt: '2026-05-06T00:00:00Z',
          finishedAt: '2026-05-06T00:00:01Z',
        },
        // Like real Playwright, a re-run reports the healed test's own result.
        testResults: failed
          ? [FAILED_TR]
          : [{ ...FAILED_TR, status: 'passed' as const, errorMessage: null }],
        artifactsPath: '/tmp/x',
        report: {},
      };
    },
  };
}

/** Seed the workflow/runs/test_results rows the real adapter would write. */
function seedFailureRows(storage: Storage): void {
  // The runs row FKs to a workflows row; seed a standalone one so the
  // insert is valid (the orchestrator's own workflow row is separate —
  // the stubbed adapter never writes these, so we stand in for it).
  const seedWfId = ulid();
  storage.db
    .prepare(
      `INSERT INTO workflows
        (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'run', '{}', 'running', 'LITE', 'running', ?, ?)`,
    )
    .run(seedWfId, '2026-05-06T00:00:00Z', '2026-05-06T00:00:00Z');
  storage.db
    .prepare(
      `INSERT INTO runs
        (id, workflow_id, test_pattern, status, passed_count, failed_count,
         flaky_count, skipped_count, duration_ms, artifacts_path, started_at, finished_at)
       VALUES (?, ?, NULL, 'failed', 0, 1, 0, 0, 1000, '/tmp/x', ?, ?)`,
    )
    .run(FAILED_TR.runId, seedWfId, '2026-05-06T00:00:00Z', '2026-05-06T00:00:01Z');
  storage.db
    .prepare(
      `INSERT INTO test_results
        (id, run_id, test_name, test_file, status, duration_ms, error_message, classification_json)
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
}

let storage: Storage;
let auditLogger: AuditLogger;
let llm: MockLlmClient;

beforeEach(() => {
  storage = Storage.open(':memory:');
  auditLogger = new AuditLogger(storage.db);
  llm = new MockLlmClient();
});

afterEach(() => {
  storage.close();
});

function statePayloads(workflowId: string): string[] {
  const rows = storage.db
    .prepare(
      `SELECT payload_json FROM audit_log
       WHERE workflow_id = ? AND event = 'workflow.state_changed' ORDER BY id`,
    )
    .all(workflowId) as Array<{ payload_json: string }>;
  return rows.map((r) => {
    const p = JSON.parse(r.payload_json) as { from: string; to: string };
    return `${p.from}->${p.to}`;
  });
}

const BASE_REGISTRY: SkillRegistry = {
  'requirements.intake': makeStubSkill('requirements.intake', 'REQUIREMENTS'),
  'risk.score': makeStubSkill('risk.score', 'REQUIREMENTS'),
  'classify.result': makeStubSkill('classify.result', 'EXECUTION'),
};

// ── healing ─────────────────────────────────────────────────────────

describe('healing FSM state (W5-T1)', () => {
  function capture(html: string): CapturePageSnapshotFn {
    return async () => ({ url: 'http://localhost/login', html });
  }

  it('routes classifying → healing and applies the fix in TRUST mode', async () => {
    seedFailureRows(storage);
    // Write the real spec file applyLocatorFix will patch. The failing
    // test_results row points at tests/auth.spec.ts; create it under a
    // temp cwd containing the old locator exactly once.
    const cwd = mkdtempSync(path.join(tmpdir(), 'qaira-heal-'));
    installPlaywrightTypeFixture(cwd);
    mkdirSync(path.join(cwd, 'tests'), { recursive: true });
    const specPath = path.join(cwd, 'tests', 'auth.spec.ts');
    writeFileSync(
      specPath,
      [
        "import { test, expect } from '@playwright/test';",
        "test('login', async ({ page }) => {",
        "  await page.getByTestId('login-btn').click();",
        '});',
        '',
      ].join('\n'),
      'utf-8',
    );

    const registry = {
      ...BASE_REGISTRY,
      'heal.locator': makeStubSkill('heal.locator', 'EXECUTION'),
    };
    // classify.result → heal_locator
    enqueueSubmit(llm, {
      classification: {
        category: 'locator_broken',
        confidence: 0.9,
        reasoning: 'selector changed',
        suggestedAction: 'heal_locator',
        signals: ['s'],
      },
      selfReportedConfidence: 0.9,
    });
    // heal.locator → a confident auto_apply fix
    enqueueSubmit(llm, {
      fix: {
        oldLocator: "page.getByTestId('login-btn')",
        newLocator: "page.getByRole('button', { name: /sign in/i })",
        fixKind: 'selector_updated',
        confidence: 0.95,
        reasoning: 'role selector is stabler',
        candidatesConsidered: [],
      },
      patchPreview: '',
      applyRecommendation: 'auto_apply',
      selfReportedConfidence: 0.95,
    });

    const orch = new Orchestrator({
      storage,
      auditLogger,
      llm,
      skills: registry,

      executionAdapter: failingAdapter() as any,
      // page HTML contains the new locator's salient token so
      // applyLocatorFix's defense-in-depth snapshot check passes.
      capturePageSnapshot: capture('<button>Sign in</button>'),
      costCap: null,
    });

    const result = await orch.runOnly({
      command: 'run',
      mode: 'TRUST',
      // noHealVerify: keep this test focused on the apply; the
      // re-verify loop has its own dedicated test below.
      args: { baseUrl: 'http://localhost/login', cwd, noHealVerify: true },
    });

    expect(result.finalState).toBe('completed');
    const transitions = statePayloads(result.workflowId);
    expect(transitions).toContain('classifying->healing');
    expect(transitions).toContain('healing->completed');
    // The fix was actually applied to the file (old locator gone, new in).
    const patched = readFileSync(specPath, 'utf-8');
    expect(patched).not.toContain("getByTestId('login-btn')");
    expect(patched).toContain("getByRole('button'");
    // The applied-heal decision was audited.
    const kinds = (
      storage.db
        .prepare(
          "SELECT payload_json FROM audit_log WHERE workflow_id = ? AND skill_id = 'heal.locator'",
        )
        .all(result.workflowId) as Array<{ payload_json: string }>
    ).map((r) => JSON.parse(r.payload_json)['kind']);
    expect(kinds).toContain('heal.heal_applied');

    rmSync(cwd, { recursive: true, force: true });
  });

  it('rejects a semantically invalid heal before publication or re-verification', async () => {
    seedFailureRows(storage);
    const cwd = mkdtempSync(path.join(tmpdir(), 'qaira-heal-invalid-'));
    installPlaywrightTypeFixture(cwd);
    mkdirSync(path.join(cwd, 'tests'), { recursive: true });
    const specPath = path.join(cwd, 'tests', 'auth.spec.ts');
    const original = [
      "import { test, expect } from '@playwright/test';",
      "test('login', async ({ page }) => {",
      "  await page.getByTestId('login-btn').click();",
      '  await expect(page).toHaveURL(/dashboard/);',
      '});',
      '',
    ].join('\n');
    writeFileSync(specPath, original, 'utf-8');
    enqueueSubmit(llm, {
      classification: {
        category: 'locator_broken',
        confidence: 0.9,
        reasoning: 'selector changed',
        suggestedAction: 'heal_locator',
        signals: ['s'],
      },
      selfReportedConfidence: 0.9,
    });
    enqueueSubmit(llm, {
      fix: {
        oldLocator: "page.getByTestId('login-btn')",
        // This remains locator-only and syntactically valid, so it reaches the
        // differential compiler and fails there because the identifier is absent.
        newLocator: 'page.getByRole(missingRole)',
        fixKind: 'selector_updated',
        confidence: 0.95,
        reasoning: 'invalid typed proposal',
        candidatesConsidered: [],
      },
      patchPreview: '',
      applyRecommendation: 'auto_apply',
      selfReportedConfidence: 0.95,
    });
    const adapter = failingAdapter();
    const run = vi.spyOn(adapter, 'run');
    const orch = new Orchestrator({
      storage,
      auditLogger,
      llm,
      skills: {
        ...BASE_REGISTRY,
        'heal.locator': makeStubSkill('heal.locator', 'EXECUTION'),
      },
      executionAdapter: adapter as any,
      capturePageSnapshot: capture('<button>Sign in</button>'),
      costCap: null,
    });
    const result = await orch.runOnly({
      command: 'run',
      mode: 'TRUST',
      args: { baseUrl: 'http://localhost/login', cwd },
    });
    expect(result.finalState).toBe('completed');
    expect(run).toHaveBeenCalledTimes(1);
    expect(readFileSync(specPath, 'utf-8')).toBe(original);
    const validations = storage.db
      .prepare(
        "SELECT payload_json FROM audit_log WHERE workflow_id = ? AND event = 'generation.validated'",
      )
      .all(result.workflowId) as Array<{ payload_json: string }>;
    expect(
      validations.some((row) => JSON.parse(row.payload_json).report?.status === 'failed'),
    ).toBe(true);
    rmSync(cwd, { recursive: true, force: true });
  });

  it('loops healing → running to re-verify, then completes when the re-run passes', async () => {
    seedFailureRows(storage);
    const cwd = mkdtempSync(path.join(tmpdir(), 'qaira-heal-rv-'));
    installPlaywrightTypeFixture(cwd);
    mkdirSync(path.join(cwd, 'tests'), { recursive: true });
    const specPath = path.join(cwd, 'tests', 'auth.spec.ts');
    writeFileSync(
      specPath,
      [
        "import { test, expect } from '@playwright/test';",
        "test('login', async ({ page }) => {",
        "  await page.getByTestId('login-btn').click();",
        '});',
        '',
      ].join('\n'),
      'utf-8',
    );
    const registry = {
      ...BASE_REGISTRY,
      'heal.locator': makeStubSkill('heal.locator', 'EXECUTION'),
    };
    enqueueSubmit(llm, {
      classification: {
        category: 'locator_broken',
        confidence: 0.9,
        reasoning: 'r',
        suggestedAction: 'heal_locator',
        signals: ['s'],
      },
      selfReportedConfidence: 0.9,
    });
    enqueueSubmit(llm, {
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

    const orch = new Orchestrator({
      storage,
      auditLogger,
      llm,
      skills: registry,

      executionAdapter: failThenPassAdapter() as any,
      capturePageSnapshot: capture('<button>Sign in</button>'),
      costCap: null,
    });

    // Re-verify is ON by default (no noHealVerify).
    const result = await orch.runOnly({
      command: 'run',
      mode: 'TRUST',
      args: { baseUrl: 'http://localhost/login', cwd },
    });

    expect(result.finalState).toBe('completed');
    const transitions = statePayloads(result.workflowId);
    // The defining edge: healing looped back to running to re-verify.
    expect(transitions).toContain('healing->running');
    // …and the second run passed, so it ended cleanly.
    expect(transitions).toContain('classifying->completed');
    const evidenceArtifacts = storage.db
      .prepare(
        "SELECT path FROM artifacts WHERE workflow_id = ? AND type = 'HealingEvidence' ORDER BY created_at",
      )
      .all(result.workflowId) as Array<{ path: string }>;
    expect(evidenceArtifacts).toHaveLength(2);
    expect(
      JSON.parse(readFileSync(path.join(cwd, evidenceArtifacts[1]!.path), 'utf-8')),
    ).toMatchObject({
      supersedesEvidenceId: expect.any(String),
      verdict: 'verified',
      rollback: { performed: false },
    });

    rmSync(cwd, { recursive: true, force: true });
  });

  // Defect 13: in `qaira run`, an unrelated failure in the re-run must not undo a correct heal.
  it('keeps a verified heal when only an unrelated test fails in the re-run', async () => {
    seedFailureRows(storage);
    const UNRELATED = {
      ...FAILED_TR,
      id: '01HEAL_UNRELATED',
      testName: 'auth > dashboard shows greeting',
      errorMessage: 'Expected: "Hello, Demo User" Received: "Hello, demo"',
    };
    storage.db
      .prepare(
        `INSERT INTO test_results
          (id, run_id, test_name, test_file, status, duration_ms, error_message, classification_json)
         VALUES (?, ?, ?, ?, 'failed', 1000, ?, NULL)`,
      )
      .run(
        UNRELATED.id,
        UNRELATED.runId,
        UNRELATED.testName,
        UNRELATED.testFile,
        UNRELATED.errorMessage,
      );
    const cwd = mkdtempSync(path.join(tmpdir(), 'qaira-heal-unrelated-'));
    installPlaywrightTypeFixture(cwd);
    mkdirSync(path.join(cwd, 'tests'), { recursive: true });
    const specPath = path.join(cwd, 'tests', 'auth.spec.ts');
    writeFileSync(
      specPath,
      [
        "import { test, expect } from '@playwright/test';",
        "test('login button missing', async ({ page }) => {",
        "  await page.getByTestId('login-btn').click();",
        '});',
        '',
      ].join('\n'),
      'utf-8',
    );
    let call = 0;
    const adapter = {
      run: async () => {
        call += 1;
        const first = call === 1;
        // Re-run: the healed test passes, the unrelated test still fails.
        const results = first
          ? [FAILED_TR]
          : [{ ...FAILED_TR, status: 'passed' as const, errorMessage: null }, UNRELATED];
        return {
          runRow: {
            id: FAILED_TR.runId,
            workflowId: 'wfX',
            testPattern: null,
            status: 'failed' as const,
            passedCount: first ? 0 : 1,
            failedCount: 1,
            flakyCount: 0,
            skippedCount: 0,
            durationMs: 1000,
            artifactsPath: '/tmp/x',
            startedAt: '2026-05-06T00:00:00Z',
            finishedAt: '2026-05-06T00:00:01Z',
          },
          testResults: results,
          artifactsPath: '/tmp/x',
          report: {},
        };
      },
    };
    const registry = {
      ...BASE_REGISTRY,
      'heal.locator': makeStubSkill('heal.locator', 'EXECUTION'),
    };
    enqueueSubmit(llm, {
      classification: {
        category: 'locator_broken',
        confidence: 0.9,
        reasoning: 'r',
        suggestedAction: 'heal_locator',
        signals: ['s'],
      },
      selfReportedConfidence: 0.9,
    });
    enqueueSubmit(llm, {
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
    // After the re-run, the unrelated failure is classified on its own merits.
    enqueueSubmit(llm, {
      classification: {
        category: 'real_failure',
        confidence: 0.8,
        reasoning: 'greeting text mismatch',
        suggestedAction: 'needs_human_review',
        signals: ['s'],
      },
      selfReportedConfidence: 0.8,
    });

    const orch = new Orchestrator({
      storage,
      auditLogger,
      llm,
      skills: registry,
      executionAdapter: adapter as any,
      capturePageSnapshot: capture('<button>Sign in</button>'),
      costCap: null,
    });
    const result = await orch.runOnly({
      command: 'run',
      mode: 'TRUST',
      args: { baseUrl: 'http://localhost/login', cwd },
    });

    const evidence = storage.db
      .prepare(
        "SELECT path FROM artifacts WHERE workflow_id = ? AND type = 'HealingEvidence' ORDER BY created_at",
      )
      .all(result.workflowId) as Array<{ path: string }>;
    expect(JSON.parse(readFileSync(path.join(cwd, evidence.at(-1)!.path), 'utf-8'))).toMatchObject({
      testName: FAILED_TR.testName,
      verdict: 'verified',
      rollback: { performed: false },
    });
    // The healed locator stays on disk.
    expect(readFileSync(specPath, 'utf-8')).toContain("getByRole('button', { name: /sign in/i })");
    // The unrelated failure is recorded as such, not as a failed heal.
    const verified = storage.db
      .prepare(
        `SELECT payload_json FROM audit_log WHERE workflow_id = ? AND payload_json LIKE '%heal_verified%'`,
      )
      .get(result.workflowId) as { payload_json: string } | undefined;
    expect(verified).toBeDefined();
    expect(JSON.parse(verified!.payload_json)).toMatchObject({
      healedTest: FAILED_TR.testName,
      unrelatedFailures: [UNRELATED.testName],
    });

    rmSync(cwd, { recursive: true, force: true });
  });

  it('commits a staged post-patch transaction after a crash before evidence registration', async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'qaira-heal-publish-recover-'));
    mkdirSync(path.join(cwd, 'tests'), { recursive: true });
    const specPath = path.join(cwd, 'tests', 'auth.spec.ts');
    const oldLocator = "page.getByTestId('login-btn')";
    const newLocator = "page.getByRole('button', { name: /sign in/i })";
    const beforeContents = `async function login(page: any) { await ${oldLocator}.click(); }\n`;
    const afterContents = beforeContents.replace(oldLocator, newLocator);
    writeFileSync(specPath, afterContents, 'utf-8');

    const workflowId = ulid();
    storage.db
      .prepare(
        `INSERT INTO workflows
          (id, command, args_json, state, mode, status, created_at, updated_at)
         VALUES (?, 'run', ?, 'healing', 'TRUST', 'running', ?, ?)`,
      )
      .run(
        workflowId,
        JSON.stringify({ cwd, baseUrl: 'http://localhost/login', noClassify: true }),
        '2026-09-06T00:00:00.000Z',
        '2026-09-06T00:00:00.000Z',
      );
    const prepared = prepareHealingEvidence({
      projectRoot: cwd,
      workflowId,
      testFile: specPath,
      fix: {
        oldLocator,
        newLocator,
        fixKind: 'selector_updated',
        confidence: 0.95,
        reasoning: 'recover publication after the source write',
        candidatesConsidered: [],
      },
      pageSnapshot: { url: 'http://localhost/login', html: '<button>Sign in</button>' },
      beforeContents,
      afterContents,
      validation: {
        profile: 'playwright-strict-v1-differential-healing',
        status: 'passed',
        compiler: { performed: true, version: '5.9.3' },
        diagnostics: [],
        beforeDiagnosticCount: 0,
        afterDiagnosticCount: 0,
      },
      verdict: 'pending_reverification',
      storage,
      auditLogger,
    });

    const run = vi.fn(async () => ({
      runRow: {
        id: '01PUBLICATION_RECOVERY_RUN',
        workflowId,
        testPattern: null,
        status: 'passed' as const,
        passedCount: 1,
        failedCount: 0,
        flakyCount: 0,
        skippedCount: 0,
        durationMs: 250,
        artifactsPath: '/tmp/recovery',
        startedAt: '2026-09-06T00:00:01.000Z',
        finishedAt: '2026-09-06T00:00:01.250Z',
      },
      testResults: [],
      artifactsPath: '/tmp/recovery',
      report: {},
    }));
    const capturePageSnapshot = vi.fn(capture('<button>Sign in</button>'));
    const orch = new Orchestrator({
      storage,
      auditLogger,
      llm,
      skills: BASE_REGISTRY,
      executionAdapter: { run } as any,
      capturePageSnapshot,
      costCap: null,
    });

    const recovered = await orch.resumeWorkflow(workflowId);
    expect(recovered).toMatchObject({ finalState: 'completed', reachedTerminal: true });
    expect(run).toHaveBeenCalledTimes(1);
    expect(capturePageSnapshot).not.toHaveBeenCalled();
    expect(readFileSync(specPath, 'utf-8')).toBe(afterContents);
    expect(findPreparedHealingEvidence({ projectRoot: cwd, workflowId, storage })).toBeNull();
    expect(
      storage.db
        .prepare(
          "SELECT COUNT(*) AS count FROM artifacts WHERE workflow_id = ? AND type = 'HealingEvidence'",
        )
        .get(workflowId),
    ).toEqual({ count: 2 });
    expect(
      auditLogger
        .listEntries({ workflowId })
        .filter(
          (entry) =>
            (entry.payload as Record<string, unknown>)['kind'] ===
            'heal.heal_recovery_publication_committed',
        ),
    ).toHaveLength(1);
    expect(prepared.manifest.verdict).toBe('pending_reverification');

    rmSync(cwd, { recursive: true, force: true });
  });

  it('resumes an evidenced patch after a crash without rerunning the healing skill', async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'qaira-heal-recover-'));
    mkdirSync(path.join(cwd, 'tests'), { recursive: true });
    const specPath = path.join(cwd, 'tests', 'auth.spec.ts');
    const oldLocator = "page.getByTestId('login-btn')";
    const newLocator = "page.getByRole('button', { name: /sign in/i })";
    const beforeContents = `async function login(page: any) { await ${oldLocator}.click(); }\n`;
    const afterContents = beforeContents.replace(oldLocator, newLocator);
    writeFileSync(specPath, afterContents, 'utf-8');

    const workflowId = ulid();
    storage.db
      .prepare(
        `INSERT INTO workflows
          (id, command, args_json, state, mode, status, created_at, updated_at)
         VALUES (?, 'run', ?, 'healing', 'TRUST', 'running', ?, ?)`,
      )
      .run(
        workflowId,
        JSON.stringify({ cwd, baseUrl: 'http://localhost/login', noClassify: true }),
        '2026-09-06T00:00:00.000Z',
        '2026-09-06T00:00:00.000Z',
      );
    recordHealingEvidence({
      projectRoot: cwd,
      workflowId,
      testFile: specPath,
      fix: {
        oldLocator,
        newLocator,
        fixKind: 'selector_updated',
        confidence: 0.95,
        reasoning: 'recover the already-applied locator patch',
        candidatesConsidered: [],
      },
      pageSnapshot: { url: 'http://localhost/login', html: '<button>Sign in</button>' },
      beforeContents,
      afterContents,
      validation: {
        profile: 'playwright-strict-v1-differential-healing',
        status: 'passed',
        compiler: { performed: true, version: '5.9.3' },
        diagnostics: [],
        beforeDiagnosticCount: 0,
        afterDiagnosticCount: 0,
      },
      verdict: 'pending_reverification',
      storage,
      auditLogger,
    });

    const run = vi.fn(async () => ({
      runRow: {
        id: '01RECOVERY_RUN',
        workflowId,
        testPattern: null,
        status: 'passed' as const,
        passedCount: 1,
        failedCount: 0,
        flakyCount: 0,
        skippedCount: 0,
        durationMs: 250,
        artifactsPath: '/tmp/recovery',
        startedAt: '2026-09-06T00:00:01.000Z',
        finishedAt: '2026-09-06T00:00:01.250Z',
      },
      testResults: [],
      artifactsPath: '/tmp/recovery',
      report: {},
    }));
    const capturePageSnapshot = vi.fn(capture('<button>Sign in</button>'));
    const orch = new Orchestrator({
      storage,
      auditLogger,
      llm,
      skills: BASE_REGISTRY,
      executionAdapter: { run } as any,
      capturePageSnapshot,
      costCap: null,
    });

    const recovered = await orch.resumeWorkflow(workflowId);
    expect(recovered).toMatchObject({ finalState: 'completed', reachedTerminal: true });
    expect(run).toHaveBeenCalledTimes(1);
    expect(capturePageSnapshot).not.toHaveBeenCalled();
    expect(readFileSync(specPath, 'utf-8')).toBe(afterContents);
    const evidenceCount = storage.db
      .prepare(
        "SELECT COUNT(*) AS count FROM artifacts WHERE workflow_id = ? AND type = 'HealingEvidence'",
      )
      .get(workflowId) as { count: number };
    expect(evidenceCount.count).toBe(2);
    const recoveryAudit = auditLogger
      .listEntries({ workflowId })
      .filter(
        (entry) =>
          (entry.payload as Record<string, unknown>)['kind'] === 'heal.heal_recovery_resumed',
      );
    expect(recoveryAudit).toHaveLength(1);

    await orch.resumeWorkflow(workflowId);
    expect(run).toHaveBeenCalledTimes(1);
    expect(
      storage.db
        .prepare(
          "SELECT COUNT(*) AS count FROM artifacts WHERE workflow_id = ? AND type = 'HealingEvidence'",
        )
        .get(workflowId),
    ).toEqual({ count: 2 });

    rmSync(cwd, { recursive: true, force: true });
  });

  it('replays a finalized rerun after a crash without executing Playwright twice', async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'qaira-heal-final-recover-'));
    mkdirSync(path.join(cwd, 'tests'), { recursive: true });
    const specPath = path.join(cwd, 'tests', 'auth.spec.ts');
    const oldLocator = "page.getByTestId('login-btn')";
    const newLocator = "page.getByRole('button', { name: /sign in/i })";
    const beforeContents = `async function login(page: any) { await ${oldLocator}.click(); }\n`;
    const afterContents = beforeContents.replace(oldLocator, newLocator);
    writeFileSync(specPath, afterContents, 'utf-8');

    const workflowId = ulid();
    storage.db
      .prepare(
        `INSERT INTO workflows
          (id, command, args_json, state, mode, status, created_at, updated_at)
         VALUES (?, 'run', ?, 'running', 'TRUST', 'running', ?, ?)`,
      )
      .run(
        workflowId,
        JSON.stringify({ cwd, noClassify: true }),
        '2026-09-06T00:00:00.000Z',
        '2026-09-06T00:00:00.000Z',
      );
    const pending = recordHealingEvidence({
      projectRoot: cwd,
      workflowId,
      testFile: specPath,
      fix: {
        oldLocator,
        newLocator,
        fixKind: 'selector_updated',
        confidence: 0.95,
        reasoning: 'recover the already-finalized rerun',
        candidatesConsidered: [],
      },
      pageSnapshot: { url: 'http://localhost/login', html: '<button>Sign in</button>' },
      beforeContents,
      afterContents,
      validation: {
        profile: 'playwright-strict-v1-differential-healing',
        status: 'passed',
        compiler: { performed: true, version: '5.9.3' },
        diagnostics: [],
        beforeDiagnosticCount: 0,
        afterDiagnosticCount: 0,
      },
      verdict: 'pending_reverification',
      storage,
      auditLogger,
    });
    const final = completeHealingEvidence({
      projectRoot: cwd,
      pending: pending.manifest,
      rerun: {
        runId: '01FINALIZED_RUN',
        status: 'passed',
        passedCount: 1,
        failedCount: 0,
        flakyCount: 0,
        skippedCount: 0,
        durationMs: 250,
      },
      verdict: 'verified',
      rollback: { performed: false, restoredFileSha256: null },
      storage,
      auditLogger,
    });

    const run = vi.fn(async () => {
      throw new Error('Playwright must not run after the verdict was durably finalized');
    });
    const orch = new Orchestrator({
      storage,
      auditLogger,
      llm,
      skills: BASE_REGISTRY,
      executionAdapter: { run } as any,
      costCap: null,
    });

    const recovered = await orch.resumeWorkflow(workflowId);
    expect(recovered).toMatchObject({ finalState: 'completed', reachedTerminal: true });
    expect(recovered.outputs['execute.playwright']).toMatchObject({
      runId: '01FINALIZED_RUN',
      runStatus: 'passed',
    });
    expect(run).not.toHaveBeenCalled();
    expect(readFileSync(specPath, 'utf-8')).toBe(afterContents);
    expect(
      auditLogger
        .listEntries({ workflowId })
        .filter(
          (entry) =>
            (entry.payload as Record<string, unknown>)['kind'] === 'heal.heal_recovery_finalized',
        ),
    ).toHaveLength(1);
    expect(final.manifest.verdict).toBe('verified');

    rmSync(cwd, { recursive: true, force: true });
  });

  it('finalizes a persisted failed rerun after a crash without executing Playwright twice', async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'qaira-heal-rerun-recover-'));
    mkdirSync(path.join(cwd, 'tests'), { recursive: true });
    const specPath = path.join(cwd, 'tests', 'auth.spec.ts');
    const oldLocator = "page.getByTestId('login-btn')";
    const newLocator = "page.getByRole('button', { name: /sign in/i })";
    const beforeContents = `async function login(page: any) { await ${oldLocator}.click(); }\n`;
    const afterContents = beforeContents.replace(oldLocator, newLocator);
    writeFileSync(specPath, afterContents, 'utf-8');

    const workflowId = ulid();
    storage.db
      .prepare(
        `INSERT INTO workflows
          (id, command, args_json, state, mode, status, created_at, updated_at)
         VALUES (?, 'run', ?, 'running', 'TRUST', 'running', ?, ?)`,
      )
      .run(
        workflowId,
        JSON.stringify({ cwd, noClassify: true }),
        '2026-09-06T00:00:00.000Z',
        '2026-09-06T00:00:00.000Z',
      );
    const pending = recordHealingEvidence({
      projectRoot: cwd,
      workflowId,
      testFile: specPath,
      fix: {
        oldLocator,
        newLocator,
        fixKind: 'selector_updated',
        confidence: 0.95,
        reasoning: 'recover the already-persisted failed rerun',
        candidatesConsidered: [],
      },
      pageSnapshot: { url: 'http://localhost/login', html: '<button>Sign in</button>' },
      beforeContents,
      afterContents,
      validation: {
        profile: 'playwright-strict-v1-differential-healing',
        status: 'passed',
        compiler: { performed: true, version: '5.9.3' },
        diagnostics: [],
        beforeDiagnosticCount: 0,
        afterDiagnosticCount: 0,
      },
      verdict: 'pending_reverification',
      storage,
      auditLogger,
    });
    const startedAt = new Date(Date.parse(pending.manifest.createdAt) + 1_000).toISOString();
    const finishedAt = new Date(Date.parse(pending.manifest.createdAt) + 2_000).toISOString();
    storage.db
      .prepare(
        `INSERT INTO runs
          (id, workflow_id, test_pattern, status, passed_count, failed_count,
           flaky_count, skipped_count, duration_ms, artifacts_path, started_at, finished_at)
         VALUES ('01PERSISTED_FAILED_RERUN', ?, NULL, 'failed', 0, 1, 0, 0, 1000, ?, ?, ?)`,
      )
      .run(workflowId, path.join(cwd, '.qaira', 'artifacts'), startedAt, finishedAt);
    storage.db
      .prepare(
        `INSERT INTO test_results
          (id, run_id, test_name, test_file, status, duration_ms, error_message,
           classification_json)
         VALUES ('01PERSISTED_FAILED_RESULT', '01PERSISTED_FAILED_RERUN', ?, ?, 'failed',
                 1000, ?, NULL)`,
      )
      .run('auth > login still fails', 'tests/auth.spec.ts', 'locator did not resolve');

    const run = vi.fn(async () => {
      throw new Error('Playwright must not run after its completed run was durably persisted');
    });
    const orch = new Orchestrator({
      storage,
      auditLogger,
      llm,
      skills: BASE_REGISTRY,
      executionAdapter: { run } as any,
      costCap: null,
    });

    const recovered = await orch.resumeWorkflow(workflowId);
    expect(recovered).toMatchObject({ finalState: 'completed', reachedTerminal: true });
    expect(recovered.outputs['execute.playwright']).toMatchObject({
      runId: '01PERSISTED_FAILED_RERUN',
      runStatus: 'failed',
      healingReverificationFailed: true,
    });
    expect(run).not.toHaveBeenCalled();
    expect(readFileSync(specPath, 'utf-8')).toBe(beforeContents);
    const evidenceArtifacts = storage.db
      .prepare(
        "SELECT path FROM artifacts WHERE workflow_id = ? AND type = 'HealingEvidence' ORDER BY created_at",
      )
      .all(workflowId) as Array<{ path: string }>;
    expect(evidenceArtifacts).toHaveLength(2);
    expect(
      JSON.parse(readFileSync(path.join(cwd, evidenceArtifacts[1]!.path), 'utf-8')),
    ).toMatchObject({
      supersedesEvidenceId: pending.manifest.evidenceId,
      verdict: 'verification_failed_rolled_back',
      rollback: { performed: true },
      reruns: [{ runId: '01PERSISTED_FAILED_RERUN', status: 'failed' }],
    });
    expect(
      auditLogger
        .listEntries({ workflowId })
        .filter(
          (entry) =>
            (entry.payload as Record<string, unknown>)['kind'] ===
            'heal.heal_recovery_rerun_finalized',
        ),
    ).toHaveLength(1);

    await orch.resumeWorkflow(workflowId);
    expect(run).not.toHaveBeenCalled();
    expect(
      storage.db
        .prepare(
          "SELECT COUNT(*) AS count FROM artifacts WHERE workflow_id = ? AND type = 'HealingEvidence'",
        )
        .get(workflowId),
    ).toEqual({ count: 2 });

    rmSync(cwd, { recursive: true, force: true });
  });

  // Defect 13 on the crash-recovery path: a persisted rerun is judged on the healed test alone.
  it('recovers a persisted rerun and keeps the heal when only an unrelated test failed', async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'qaira-heal-rerun-unrelated-'));
    mkdirSync(path.join(cwd, 'tests'), { recursive: true });
    const specPath = path.join(cwd, 'tests', 'auth.spec.ts');
    const oldLocator = "page.getByTestId('login-btn')";
    const newLocator = "page.getByRole('button', { name: /sign in/i })";
    const beforeContents = `async function login(page: any) { await ${oldLocator}.click(); }\n`;
    const afterContents = beforeContents.replace(oldLocator, newLocator);
    writeFileSync(specPath, afterContents, 'utf-8');

    const workflowId = ulid();
    storage.db
      .prepare(
        `INSERT INTO workflows
          (id, command, args_json, state, mode, status, created_at, updated_at)
         VALUES (?, 'run', ?, 'running', 'TRUST', 'running', ?, ?)`,
      )
      .run(
        workflowId,
        JSON.stringify({ cwd, noClassify: true }),
        '2026-09-06T00:00:00.000Z',
        '2026-09-06T00:00:00.000Z',
      );
    const pending = recordHealingEvidence({
      projectRoot: cwd,
      workflowId,
      testFile: specPath,
      testName: 'auth > login button submits',
      fix: {
        oldLocator,
        newLocator,
        fixKind: 'selector_updated',
        confidence: 0.95,
        reasoning: 'heal verified by the persisted rerun',
        candidatesConsidered: [],
      },
      pageSnapshot: { url: 'http://localhost/login', html: '<button>Sign in</button>' },
      beforeContents,
      afterContents,
      validation: {
        profile: 'playwright-strict-v1-differential-healing',
        status: 'passed',
        compiler: { performed: true, version: '5.9.3' },
        diagnostics: [],
        beforeDiagnosticCount: 0,
        afterDiagnosticCount: 0,
      },
      verdict: 'pending_reverification',
      storage,
      auditLogger,
    });
    const startedAt = new Date(Date.parse(pending.manifest.createdAt) + 1_000).toISOString();
    const finishedAt = new Date(Date.parse(pending.manifest.createdAt) + 2_000).toISOString();
    storage.db
      .prepare(
        `INSERT INTO runs
          (id, workflow_id, test_pattern, status, passed_count, failed_count,
           flaky_count, skipped_count, duration_ms, artifacts_path, started_at, finished_at)
         VALUES ('01PERSISTED_MIXED_RERUN', ?, NULL, 'failed', 1, 1, 0, 0, 1000, ?, ?, ?)`,
      )
      .run(workflowId, path.join(cwd, '.qaira', 'artifacts'), startedAt, finishedAt);
    const insertResult = storage.db.prepare(
      `INSERT INTO test_results
        (id, run_id, test_name, test_file, status, duration_ms, error_message, classification_json)
       VALUES (?, '01PERSISTED_MIXED_RERUN', ?, 'tests/auth.spec.ts', ?, 1000, ?, NULL)`,
    );
    insertResult.run('01HEALED_PASSED', 'auth > login button submits', 'passed', null);
    insertResult.run('01UNRELATED_FAILED', 'auth > dashboard shows greeting', 'failed', 'mismatch');

    const run = vi.fn(async () => {
      throw new Error('Playwright must not run after its completed run was durably persisted');
    });
    const orch = new Orchestrator({
      storage,
      auditLogger,
      llm,
      skills: BASE_REGISTRY,
      executionAdapter: { run } as any,
      costCap: null,
    });

    const recovered = await orch.resumeWorkflow(workflowId);
    expect(run).not.toHaveBeenCalled();
    expect(recovered.outputs['execute.playwright']).toMatchObject({
      healingReverificationFailed: false,
    });
    expect(readFileSync(specPath, 'utf-8')).toBe(afterContents);
    const evidenceArtifacts = storage.db
      .prepare(
        "SELECT path FROM artifacts WHERE workflow_id = ? AND type = 'HealingEvidence' ORDER BY created_at",
      )
      .all(workflowId) as Array<{ path: string }>;
    expect(
      JSON.parse(readFileSync(path.join(cwd, evidenceArtifacts.at(-1)!.path), 'utf-8')),
    ).toMatchObject({
      testName: 'auth > login button submits',
      verdict: 'verified',
      rollback: { performed: false },
    });

    rmSync(cwd, { recursive: true, force: true });
  });

  it('terminates the re-verify loop for a persistently failing test (no infinite loop)', async () => {
    // Adapter always fails; the classifier always says heal_locator. A
    // failed healing re-verification must roll back once and suppress an
    // immediate identical re-apply, so the workflow terminates cleanly.
    seedFailureRows(storage);
    const cwd = mkdtempSync(path.join(tmpdir(), 'qaira-heal-cap-'));
    installPlaywrightTypeFixture(cwd);
    mkdirSync(path.join(cwd, 'tests'), { recursive: true });
    const specPath = path.join(cwd, 'tests', 'auth.spec.ts');
    const original = [
      "import { test } from '@playwright/test';",
      "test('login', async ({ page }) => {",
      "  await page.getByTestId('login-btn').click();",
      '});',
      '',
    ].join('\n');
    writeFileSync(specPath, original, 'utf-8');
    const registry = {
      ...BASE_REGISTRY,
      'heal.locator': makeStubSkill('heal.locator', 'EXECUTION'),
    };
    for (let i = 0; i < 4; i += 1) {
      enqueueSubmit(llm, {
        classification: {
          category: 'locator_broken',
          confidence: 0.9,
          reasoning: 'r',
          suggestedAction: 'heal_locator',
          signals: ['s'],
        },
        selfReportedConfidence: 0.9,
      });
      enqueueSubmit(llm, {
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
    }

    const orch = new Orchestrator({
      storage,
      auditLogger,
      llm,
      skills: registry,

      executionAdapter: failingAdapter() as any,
      capturePageSnapshot: capture('<button>Sign in</button>'),
      costCap: null,
    });

    const result = await orch.runOnly({
      command: 'run',
      mode: 'TRUST',
      args: { baseUrl: 'http://localhost/login', cwd },
    });

    expect(result.finalState).toBe('completed');
    // The loop terminated after one failed proposal and restored the exact source.
    const appliedCount = (
      storage.db
        .prepare(
          "SELECT payload_json FROM audit_log WHERE workflow_id = ? AND skill_id = 'heal.locator'",
        )
        .all(result.workflowId) as Array<{ payload_json: string }>
    ).filter((r) => JSON.parse(r.payload_json)['kind'] === 'heal.heal_applied').length;
    expect(appliedCount).toBe(1);
    expect(readFileSync(specPath, 'utf-8')).toBe(original);
    const evidenceArtifacts = storage.db
      .prepare(
        "SELECT path FROM artifacts WHERE workflow_id = ? AND type = 'HealingEvidence' ORDER BY created_at",
      )
      .all(result.workflowId) as Array<{ path: string }>;
    expect(evidenceArtifacts).toHaveLength(2);
    expect(
      JSON.parse(readFileSync(path.join(cwd, evidenceArtifacts[1]!.path), 'utf-8')),
    ).toMatchObject({
      verdict: 'verification_failed_rolled_back',
      rollback: { performed: true },
    });

    rmSync(cwd, { recursive: true, force: true });
  });

  it('records but does not apply the fix in LITE mode (no surprise edits)', async () => {
    seedFailureRows(storage);
    const registry = {
      ...BASE_REGISTRY,
      'heal.locator': makeStubSkill('heal.locator', 'EXECUTION'),
    };
    enqueueSubmit(llm, {
      classification: {
        category: 'locator_broken',
        confidence: 0.9,
        reasoning: 'r',
        suggestedAction: 'heal_locator',
        signals: ['s'],
      },
      selfReportedConfidence: 0.9,
    });
    enqueueSubmit(llm, {
      fix: {
        oldLocator: "page.getByTestId('login-btn')",
        newLocator: "page.getByRole('button')",
        fixKind: 'selector_updated',
        confidence: 0.95,
        reasoning: 'r',
        candidatesConsidered: [],
      },
      patchPreview: '',
      applyRecommendation: 'auto_apply',
      selfReportedConfidence: 0.95,
    });

    const orch = new Orchestrator({
      storage,
      auditLogger,
      llm,
      skills: registry,

      executionAdapter: failingAdapter() as any,
      capturePageSnapshot: capture('<html></html>'),
      costCap: null,
    });

    const result = await orch.runOnly({
      command: 'run',
      mode: 'LITE',
      args: { baseUrl: 'http://localhost/login' },
    });

    expect(result.finalState).toBe('completed');
    const kinds = (
      storage.db
        .prepare(
          "SELECT payload_json FROM audit_log WHERE workflow_id = ? AND skill_id = 'heal.locator'",
        )
        .all(result.workflowId) as Array<{ payload_json: string }>
    ).map((r) => JSON.parse(r.payload_json)['kind']);
    // A proposal was recorded, but no application happened.
    expect(kinds).toContain('heal.heal_proposed');
  });

  it('completes gracefully when no baseUrl is configured', async () => {
    seedFailureRows(storage);
    const registry = {
      ...BASE_REGISTRY,
      'heal.locator': makeStubSkill('heal.locator', 'EXECUTION'),
    };
    enqueueSubmit(llm, {
      classification: {
        category: 'locator_broken',
        confidence: 0.9,
        reasoning: 'r',
        suggestedAction: 'heal_locator',
        signals: ['s'],
      },
      selfReportedConfidence: 0.9,
    });

    const orch = new Orchestrator({
      storage,
      auditLogger,
      llm,
      skills: registry,

      executionAdapter: failingAdapter() as any,
      capturePageSnapshot: capture('<html></html>'),
      costCap: null,
    });

    // No baseUrl in args → heal_skipped, completes without calling heal.locator.
    const result = await orch.runOnly({
      command: 'run',
      mode: 'TRUST',
      args: {},
    });

    expect(result.finalState).toBe('completed');
    const kinds = (
      storage.db
        .prepare(
          "SELECT payload_json FROM audit_log WHERE workflow_id = ? AND skill_id = 'heal.locator'",
        )
        .all(result.workflowId) as Array<{ payload_json: string }>
    ).map((r) => JSON.parse(r.payload_json)['kind']);
    expect(kinds).toContain('heal.heal_skipped');
  });

  it('records heal_no_fix when heal.locator returns no actionable fix', async () => {
    seedFailureRows(storage);
    const registry = {
      ...BASE_REGISTRY,
      'heal.locator': makeStubSkill('heal.locator', 'EXECUTION'),
    };
    enqueueSubmit(llm, {
      classification: {
        category: 'locator_broken',
        confidence: 0.9,
        reasoning: 'r',
        suggestedAction: 'heal_locator',
        signals: ['s'],
      },
      selfReportedConfidence: 0.9,
    });
    enqueueSubmit(llm, {
      fix: {
        oldLocator: '(unknown)',
        newLocator: '(unknown)',
        fixKind: 'no_fix_found',
        confidence: 0.2,
        reasoning: 'could not find a stable alternative',
        candidatesConsidered: [],
      },
      patchPreview: '',
      applyRecommendation: 'do_not_apply',
      selfReportedConfidence: 0.2,
    });

    const orch = new Orchestrator({
      storage,
      auditLogger,
      llm,
      skills: registry,

      executionAdapter: failingAdapter() as any,
      capturePageSnapshot: capture('<html></html>'),
      costCap: null,
    });
    const result = await orch.runOnly({
      command: 'run',
      mode: 'TRUST',
      args: { baseUrl: 'http://localhost/login' },
    });
    expect(result.finalState).toBe('completed');
    const kinds = (
      storage.db
        .prepare(
          "SELECT payload_json FROM audit_log WHERE workflow_id = ? AND skill_id = 'heal.locator'",
        )
        .all(result.workflowId) as Array<{ payload_json: string }>
    ).map((r) => JSON.parse(r.payload_json)['kind']);
    expect(kinds).toContain('heal.heal_no_fix');
  });

  // OpenAI live run (O7): a "fix" whose new locator equals the old one was
  // offered as a proposal to apply.
  it('records heal_no_fix when the proposed locator is identical to the old one', async () => {
    seedFailureRows(storage);
    const registry = {
      ...BASE_REGISTRY,
      'heal.locator': makeStubSkill('heal.locator', 'EXECUTION'),
    };
    enqueueSubmit(llm, {
      classification: {
        category: 'locator_broken',
        confidence: 0.9,
        reasoning: 'r',
        suggestedAction: 'heal_locator',
        signals: ['s'],
      },
      selfReportedConfidence: 0.9,
    });
    enqueueSubmit(llm, {
      fix: {
        oldLocator: "page.getByTestId('login-btn')",
        newLocator: "page.getByTestId('login-btn')",
        fixKind: 'selector_updated',
        confidence: 0.8,
        reasoning: 'the locator looks right',
        candidatesConsidered: [],
      },
      patchPreview: '',
      applyRecommendation: 'human_review',
      selfReportedConfidence: 0.8,
    });
    const orch = new Orchestrator({
      storage,
      auditLogger,
      llm,
      skills: registry,

      executionAdapter: failingAdapter() as any,
      capturePageSnapshot: capture('<html></html>'),
      costCap: null,
    });
    const result = await orch.runOnly({
      command: 'run',
      mode: 'LITE',
      args: { baseUrl: 'http://localhost/login' },
    });
    const kinds = (
      storage.db
        .prepare(
          "SELECT payload_json FROM audit_log WHERE workflow_id = ? AND skill_id = 'heal.locator'",
        )
        .all(result.workflowId) as Array<{ payload_json: string }>
    ).map((r) => JSON.parse(r.payload_json)['kind']);
    expect(kinds).toContain('heal.heal_no_fix');
    expect(kinds).not.toContain('heal.heal_proposed');
  });

  it('completes gracefully when page capture throws', async () => {
    seedFailureRows(storage);
    const registry = {
      ...BASE_REGISTRY,
      'heal.locator': makeStubSkill('heal.locator', 'EXECUTION'),
    };
    enqueueSubmit(llm, {
      classification: {
        category: 'locator_broken',
        confidence: 0.9,
        reasoning: 'r',
        suggestedAction: 'heal_locator',
        signals: ['s'],
      },
      selfReportedConfidence: 0.9,
    });

    const orch = new Orchestrator({
      storage,
      auditLogger,
      llm,
      skills: registry,

      executionAdapter: failingAdapter() as any,
      capturePageSnapshot: async () => {
        throw new Error('playwright not installed');
      },
      costCap: null,
    });
    const result = await orch.runOnly({
      command: 'run',
      mode: 'TRUST',
      args: { baseUrl: 'http://localhost/login' },
    });
    expect(result.finalState).toBe('completed');
    const kinds = (
      storage.db
        .prepare(
          "SELECT payload_json FROM audit_log WHERE workflow_id = ? AND skill_id = 'heal.locator'",
        )
        .all(result.workflowId) as Array<{ payload_json: string }>
    ).map((r) => JSON.parse(r.payload_json)['kind']);
    expect(kinds).toContain('heal.heal_skipped');
  });
});

// ── defect_triage ───────────────────────────────────────────────────

describe('defect_triage FSM state (W8-T3)', () => {
  it('routes classifying → defect_triage and files to stdout', async () => {
    seedFailureRows(storage);
    const registry = {
      ...BASE_REGISTRY,
      'defect.create': makeStubSkill('defect.create', 'SPECIALIZED'),
    };
    enqueueSubmit(llm, {
      classification: {
        category: 'real_failure',
        confidence: 0.9,
        reasoning: 'genuine bug',
        suggestedAction: 'create_defect',
        signals: ['s'],
      },
      selfReportedConfidence: 0.9,
    });
    enqueueSubmit(llm, {
      defect: { title: 'login broken', body: 'repro', labels: ['qaira'], severity: 'high' },
      filed: { target: 'stdout', success: true },
      selfReportedConfidence: 0.9,
    });

    const orch = new Orchestrator({
      storage,
      auditLogger,
      llm,
      skills: registry,

      executionAdapter: failingAdapter() as any,
      costCap: null,
    });

    const result = await orch.runOnly({
      command: 'run',
      mode: 'LITE',
      args: {},
    });

    expect(result.finalState).toBe('completed');
    const transitions = statePayloads(result.workflowId);
    expect(transitions).toContain('classifying->defect_triage');
    expect(transitions).toContain('defect_triage->completed');
  });

  it('files to a github target via the injected mcpClient (repo/project threaded)', async () => {
    seedFailureRows(storage);
    // An earlier passing run: "flaky" needs a pass on record (defect 18).
    const earlierWf = ulid();
    storage.db
      .prepare(
        `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
         VALUES (?, 'run', '{}', 'completed', 'LITE', 'succeeded', ?, ?)`,
      )
      .run(earlierWf, '2026-05-05T00:00:00Z', '2026-05-05T00:00:00Z');
    storage.db
      .prepare(
        `INSERT INTO runs (id, workflow_id, test_pattern, status, passed_count, failed_count,
           flaky_count, skipped_count, duration_ms, artifacts_path, started_at, finished_at)
         VALUES ('01HEAL_RUN_EARLIER', ?, NULL, 'passed', 1, 0, 0, 0, 1000, '/tmp/x', ?, ?)`,
      )
      .run(earlierWf, '2026-05-05T00:00:00Z', '2026-05-05T00:00:01Z');
    storage.db
      .prepare(
        `INSERT INTO test_results (id, run_id, test_name, test_file, status, duration_ms, error_message, classification_json)
         VALUES ('01HEAL_PASS_EARLIER', '01HEAL_RUN_EARLIER', ?, ?, 'passed', 1000, NULL, NULL)`,
      )
      .run(FAILED_TR.testName, FAILED_TR.testFile);
    const registry = {
      ...BASE_REGISTRY,
      'defect.create': makeStubSkill('defect.create', 'SPECIALIZED'),
    };
    enqueueSubmit(llm, {
      classification: {
        category: 'flaky',
        confidence: 0.8,
        reasoning: 'intermittent',
        suggestedAction: 'create_defect',
        signals: ['s'],
      },
      selfReportedConfidence: 0.8,
    });
    enqueueSubmit(llm, {
      defect: { title: 'flaky login', body: 'sometimes fails', labels: [], severity: 'medium' },
      filed: { target: 'github', success: true },
      selfReportedConfidence: 0.8,
    });

    // Minimal McpClient stub: callTool returns a created-issue result.
    const calls: Array<{ server: string; tool: string; args?: Record<string, unknown> }> = [];
    const mcpClient = {
      callTool: async (args: { server: string; tool: string; args?: Record<string, unknown> }) => {
        calls.push({ server: args.server, tool: args.tool, args: args.args });
        return { content: [{ type: 'text', text: 'https://github.com/o/r/issues/1' }] };
      },
    } as any;

    const orch = new Orchestrator({
      storage,
      auditLogger,
      llm,
      skills: registry,

      executionAdapter: failingAdapter() as any,
      mcpClient,
      costCap: null,
    });
    const result = await orch.runOnly({
      command: 'run',
      mode: 'LITE',
      args: { defectTarget: 'github', defectRepo: 'o/r', defectProject: 'QA' },
    });

    expect(result.finalState).toBe('completed');
    // The github MCP tool was invoked (severity 'medium' for a flaky bug,
    // exercising the non-real_failure severity branch).
    expect(calls.some((c) => c.server === 'github')).toBe(true);
    expect(calls[0]?.args?.['body']).toMatch(/qaira-idempotency:qaira-defect-v1:/);

    // Simulate a crash after the external result committed but before the state transition. The
    // generated defect and filed result must both replay without another LLM or MCP call.
    storage.db
      .prepare(
        `UPDATE workflows
         SET state = 'defect_triage', status = 'running', finished_at = NULL
         WHERE id = ?`,
      )
      .run(result.workflowId);
    const resumed = await orch.resumeWorkflow(result.workflowId);
    expect(resumed.finalState).toBe('completed');
    expect(llm.callCount()).toBe(2);
    expect(calls).toHaveLength(1);
    const kinds = auditLogger
      .listEntries({ workflowId: result.workflowId })
      .map((entry) => (entry.payload as Record<string, unknown>)['kind']);
    expect(kinds).toContain('defect_triage.defect_recovered');
  });

  it('surfaces and preserves an ambiguous external filing without retrying on resume', async () => {
    seedFailureRows(storage);
    const registry = {
      ...BASE_REGISTRY,
      'defect.create': makeStubSkill('defect.create', 'SPECIALIZED'),
    };
    enqueueSubmit(llm, {
      classification: {
        category: 'real_failure',
        confidence: 0.9,
        reasoning: 'genuine bug',
        suggestedAction: 'create_defect',
        signals: ['s'],
      },
      selfReportedConfidence: 0.9,
    });
    enqueueSubmit(llm, {
      defect: { title: 'login broken', body: 'repro', labels: [], severity: 'high' },
      filed: { target: 'github', success: true },
      selfReportedConfidence: 0.9,
    });
    let mcpCalls = 0;
    const mcpClient = {
      callTool: async () => {
        mcpCalls += 1;
        throw new Error('socket closed after dispatch');
      },
    } as any;
    const warningMessages: string[] = [];
    const onEvent = (event: { kind: string; warnings?: string[] }) => {
      if (event.kind === 'skill_completed') warningMessages.push(...(event.warnings ?? []));
    };
    const orch = new Orchestrator({
      storage,
      auditLogger,
      llm,
      skills: registry,
      executionAdapter: failingAdapter() as any,
      mcpClient,
      costCap: null,
    });

    const first = await orch.runOnly({
      command: 'run',
      mode: 'LITE',
      args: { defectTarget: 'github', defectRepo: 'o/r' },
      onEvent: onEvent as any,
    });
    expect(first.finalState).toBe('completed');
    expect(mcpCalls).toBe(1);
    expect(warningMessages.join('\n')).toMatch(/remote outcome is uncertain/i);

    storage.db
      .prepare(
        `UPDATE workflows
         SET state = 'defect_triage', status = 'running', finished_at = NULL
         WHERE id = ?`,
      )
      .run(first.workflowId);
    const resumed = await orch.resumeWorkflow(first.workflowId, { onEvent: onEvent as any });
    expect(resumed.finalState).toBe('completed');
    expect(llm.callCount()).toBe(2);
    expect(mcpCalls).toBe(1);
    const kinds = auditLogger
      .listEntries({ workflowId: first.workflowId })
      .map((entry) => (entry.payload as Record<string, unknown>)['kind']);
    expect(kinds).toContain('defect_triage.defect_reconciliation_required');
  });

  it('audits defect_skill_failed and still completes when defect.create throws', async () => {
    seedFailureRows(storage);
    const registry = {
      ...BASE_REGISTRY,
      'defect.create': makeStubSkill('defect.create', 'SPECIALIZED'),
    };
    enqueueSubmit(llm, {
      classification: {
        category: 'real_failure',
        confidence: 0.9,
        reasoning: 'bug',
        suggestedAction: 'create_defect',
        signals: ['s'],
      },
      selfReportedConfidence: 0.9,
    });
    // No defect.create response enqueued → the skill run throws
    // ("no responses queued"), exercising the defect_skill_failed branch.

    const orch = new Orchestrator({
      storage,
      auditLogger,
      llm,
      skills: registry,

      executionAdapter: failingAdapter() as any,
      costCap: null,
    });
    const result = await orch.runOnly({ command: 'run', mode: 'LITE', args: {} });

    // The triage step swallows the per-defect failure and completes.
    expect(result.finalState).toBe('completed');
    const kinds = (
      storage.db
        .prepare(
          "SELECT payload_json FROM audit_log WHERE workflow_id = ? AND skill_id = 'defect.create'",
        )
        .all(result.workflowId) as Array<{ payload_json: string }>
    ).map((r) => JSON.parse(r.payload_json)['kind']);
    expect(kinds).toContain('defect_triage.defect_skill_failed');
  });

  // v0.6 exit gate: no external defect without reproduction or explicit override.
  describe('reproduction before external filing', () => {
    const realFailure = {
      classification: {
        category: 'real_failure',
        confidence: 0.9,
        reasoning: 'genuine bug',
        suggestedAction: 'create_defect',
        signals: ['s'],
      },
      selfReportedConfidence: 0.9,
    };
    const defectAnswer = {
      defect: { title: 'login broken', body: 'repro', labels: [], severity: 'high' },
      filed: { target: 'github', success: true },
      selfReportedConfidence: 0.9,
    };
    const registry = () => ({
      ...BASE_REGISTRY,
      'defect.create': makeStubSkill('defect.create', 'SPECIALIZED'),
    });
    const kindsOf = (workflowId: string): Array<Record<string, unknown>> =>
      auditLogger
        .listEntries({ workflowId })
        .map((entry) => entry.payload as Record<string, unknown>)
        .filter((p) => typeof p['kind'] === 'string');

    it('re-runs the failure and does not file it when it passes', async () => {
      seedFailureRows(storage);
      enqueueSubmit(llm, realFailure);
      let mcpCalls = 0;
      const mcpClient = {
        callTool: async () => {
          mcpCalls += 1;
          return { content: [{ type: 'text', text: 'https://github.com/o/r/issues/1' }] };
        },
      } as any;
      const adapter = failThenPassAdapter();
      const runs: Array<Record<string, unknown>> = [];
      const recording = {
        run: async (opts: Record<string, unknown>) => {
          runs.push(opts);
          return adapter.run();
        },
      };
      const orch = new Orchestrator({
        storage,
        auditLogger,
        llm,
        skills: registry(),
        executionAdapter: recording as any,
        mcpClient,
        costCap: null,
      });
      const result = await orch.runOnly({
        command: 'run',
        mode: 'LITE',
        args: { defectTarget: 'github', defectRepo: 'o/r' },
      });
      expect(result.finalState).toBe('completed');
      expect(mcpCalls).toBe(0);
      // Only the classification call: no defect report was written for it.
      expect(llm.callCount()).toBe(1);
      // The re-run was that test alone, with no retries.
      expect(runs).toHaveLength(2);
      expect(runs[1]?.['files']).toEqual([FAILED_TR.testFile]);
      expect(runs[1]?.['extraArgs']).toEqual(expect.arrayContaining(['--retries=0', '--grep']));
      const payloads = kindsOf(result.workflowId);
      expect(payloads).toContainEqual(
        expect.objectContaining({ kind: 'defect_triage.defect_reproduction', outcome: 'passed' }),
      );
      expect(payloads).toContainEqual(
        expect.objectContaining({ kind: 'defect_triage.defect_not_reproduced', target: 'github' }),
      );
    });

    it('files a failure that fails again the same way', async () => {
      seedFailureRows(storage);
      enqueueSubmit(llm, realFailure);
      enqueueSubmit(llm, defectAnswer);
      let mcpCalls = 0;
      const mcpClient = {
        callTool: async () => {
          mcpCalls += 1;
          return { content: [{ type: 'text', text: 'https://github.com/o/r/issues/1' }] };
        },
      } as any;
      const orch = new Orchestrator({
        storage,
        auditLogger,
        llm,
        skills: registry(),
        executionAdapter: failingAdapter() as any,
        mcpClient,
        costCap: null,
      });
      const result = await orch.runOnly({
        command: 'run',
        mode: 'LITE',
        args: { defectTarget: 'github', defectRepo: 'o/r' },
      });
      expect(mcpCalls).toBe(1);
      expect(kindsOf(result.workflowId)).toContainEqual(
        expect.objectContaining({
          kind: 'defect_triage.defect_reproduction',
          outcome: 'reproduced',
        }),
      );
    });

    it('files without a re-run only under the explicit override, and audits it', async () => {
      seedFailureRows(storage);
      enqueueSubmit(llm, realFailure);
      enqueueSubmit(llm, defectAnswer);
      let mcpCalls = 0;
      const mcpClient = {
        callTool: async () => {
          mcpCalls += 1;
          return { content: [{ type: 'text', text: 'https://github.com/o/r/issues/1' }] };
        },
      } as any;
      let adapterRuns = 0;
      const adapter = failingAdapter();
      const orch = new Orchestrator({
        storage,
        auditLogger,
        llm,
        skills: registry(),
        executionAdapter: {
          run: async () => {
            adapterRuns += 1;
            return adapter.run();
          },
        } as any,
        mcpClient,
        costCap: null,
      });
      const result = await orch.runOnly({
        command: 'run',
        mode: 'LITE',
        args: { defectTarget: 'github', defectRepo: 'o/r', reproduceDefects: false },
      });
      expect(adapterRuns).toBe(1);
      expect(mcpCalls).toBe(1);
      expect(kindsOf(result.workflowId)).toContainEqual(
        expect.objectContaining({
          kind: 'defect_triage.defect_reproduction',
          outcome: 'skipped_by_config',
        }),
      );
    });

    it('does not re-run for the stdout target', async () => {
      seedFailureRows(storage);
      enqueueSubmit(llm, realFailure);
      enqueueSubmit(llm, { ...defectAnswer, filed: { target: 'stdout', success: true } });
      let adapterRuns = 0;
      const adapter = failingAdapter();
      const orch = new Orchestrator({
        storage,
        auditLogger,
        llm,
        skills: registry(),
        executionAdapter: {
          run: async () => {
            adapterRuns += 1;
            return adapter.run();
          },
        } as any,
        costCap: null,
      });
      await orch.runOnly({ command: 'run', mode: 'LITE', args: {} });
      expect(adapterRuns).toBe(1);
    });
  });
});

// ── blocked-resume guard ────────────────────────────────────────────

describe('resumeWorkflow — blocked-resume guard', () => {
  function gateRegistry(): SkillRegistry {
    return {
      ...BASE_REGISTRY,
      // Gates decide on the runner's adjusted confidence, so the stub's
      // confidence follows the output's self-report (0.4 below).
      'design.web': {
        ...makeStubSkill('design.web', 'DESIGN'),
        confidenceFn: (output: unknown) =>
          (output as { selfReportedConfidence?: number }).selfReportedConfidence ?? 0.9,
      },
      'write.web': makeStubSkill('write.web', 'WRITING'),
    };
  }

  // FULL mode + HIGH risk → design_review blocks (per the decision matrix).
  function enqueueUpToBlock(llm: MockLlmClient): void {
    enqueueSubmit(llm, {
      requirements: [{ id: 'r1', text: 'x' }],
      detectedFeatureName: 'feat',
    });
    enqueueSubmit(llm, { overallLevel: 'HIGH', score: 'HIGH', factors: [] });
    enqueueSubmit(llm, {
      designSpec: { feature: 'f', scenarios: [{ id: 's1', name: 'h' }] },
      selfReportedConfidence: 0.4,
    });
  }

  it('blocks at the design gate, then a bare resume with a pending gate is a no-op', async () => {
    enqueueUpToBlock(llm);
    const orch = new Orchestrator({
      storage,
      auditLogger,
      llm,
      skills: gateRegistry(),
      gateConfig: { nonInteractive: false },
      costCap: null,
    });

    const blocked = await orch.startWorkflow({
      command: 'test',
      mode: 'FULL',
      args: { description: 'x' },
    });
    expect(blocked.status).toBe('blocked');
    expect(blocked.finalState).toBe('design_gate');

    const auditCountBefore = (
      storage.db
        .prepare('SELECT COUNT(*) AS n FROM audit_log WHERE workflow_id = ?')
        .get(blocked.workflowId) as { n: number }
    ).n;

    // Resume WITHOUT resolving the gate — the guard must no-op.
    const resumed = await orch.resumeWorkflow(blocked.workflowId);
    expect(resumed.status).toBe('blocked');
    expect(resumed.finalState).toBe('design_gate');
    expect(resumed.reachedTerminal).toBe(false);

    // No new state transitions / skill runs happened.
    const auditCountAfter = (
      storage.db
        .prepare('SELECT COUNT(*) AS n FROM audit_log WHERE workflow_id = ?')
        .get(blocked.workflowId) as { n: number }
    ).n;
    expect(auditCountAfter).toBe(auditCountBefore);
  });

  it('continues past the gate once it is resolved (approved)', async () => {
    enqueueUpToBlock(llm);
    const orch = new Orchestrator({
      storage,
      auditLogger,
      llm,
      skills: gateRegistry(),
      gateConfig: { nonInteractive: false },
      costCap: null,
    });

    const blocked = await orch.startWorkflow({
      command: 'test',
      mode: 'FULL',
      args: { description: 'x' },
    });
    expect(blocked.status).toBe('blocked');

    // Resolve the pending design_review gate as approved (what `qaira
    // review` does), then enqueue the write.web output the resumed FSM
    // needs, then resume.
    const gate = storage.db
      .prepare("SELECT id FROM gates WHERE workflow_id = ? AND gate_type = 'design_review'")
      .get(blocked.workflowId) as { id: string };
    storage.db
      .prepare(
        `UPDATE gates SET status = 'approved', resolved_by = 'human',
           resolution_reason = 'ok', resolved_at = ? WHERE id = ?`,
      )
      .run('2026-05-06T00:00:02Z', gate.id);

    enqueueSubmit(llm, {
      files: [{ kind: 'spec', path: 'tests/x.spec.ts', contents: '// stub' }],
      selfReportedConfidence: 0.9,
    });

    const resumed = await orch.resumeWorkflow(blocked.workflowId);
    // FULL + HIGH also blocks writing_review; the point is the guard let
    // resume PROCEED past the resolved design gate (it didn't no-op).
    const transitions = statePayloads(resumed.workflowId);
    expect(transitions).toContain('design_gate->writing');
  });
});
