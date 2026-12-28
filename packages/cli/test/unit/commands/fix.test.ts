import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AuditLogger,
  PlaywrightSubprocessAdapter,
  ReviewRecordsRepository,
  Storage,
  WorkflowsRepository,
} from '@qaira/runtime';
import { installPlaywrightTypeFixture, MockLlmClient } from '@qaira/runtime/test-helpers';
import { ulid } from '@qaira/shared';
import { decideApplyAction, extractLocatorFromError, runFix } from '../../../src/commands/fix.js';
import { runInit } from '../../../src/commands/init.js';
import { runReview } from '../../../src/commands/review.js';
import { ExitCode } from '../../../src/exit-codes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Reuse the runtime's mock-playwright fixture so the re-run step
// doesn't need a real Playwright install.
const mockScript = path.resolve(
  __dirname,
  '../../../../runtime/test/fixtures/playwright/mock-playwright.mjs',
);
const fixturesRoot = path.dirname(mockScript);

let tmpDir: string;
let storage: Storage;

const SAMPLE_SPEC = `import { test, expect } from '@playwright/test';

test('S1: signs up', async ({ page }) => {
  await page.goto('/signup');
  await page.getByTestId('signup-submit').click();
  await expect(page).toHaveURL(/\\/dashboard/);
});
`;

const SAMPLE_HTML =
  '<form data-testid="signup-form">' +
  '<button data-testid="submit-signup">Create account</button>' +
  '</form>';

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-fix-cmd-'));
  runInit({ cwd: tmpDir, nonInteractive: true, force: true });
  installPlaywrightTypeFixture(tmpDir);
  storage = Storage.open(path.join(tmpDir, '.qaira', 'workflows.db'), {
    skipMigrations: true,
  });

  // Spec on disk that needs healing.
  const specRel = 'tests/auth/signup.spec.ts';
  const specAbs = path.join(tmpDir, specRel);
  mkdirSync(path.dirname(specAbs), { recursive: true });
  writeFileSync(specAbs, SAMPLE_SPEC);

  // Pre-seed a workflow + run + failed test_results row so the fix
  // command can find a target. Mirrors what `qaira run` would have
  // produced.
  const wfId = ulid();
  const runId = ulid();
  const trId = ulid();
  storage.db
    .prepare(
      `INSERT INTO workflows
        (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'run', '{}', 'completed', 'LITE', 'succeeded', ?, ?)`,
    )
    .run(wfId, '2026-05-07T00:00:00Z', '2026-05-07T00:00:01Z');
  storage.db
    .prepare(
      `INSERT INTO runs
        (id, workflow_id, test_pattern, status, passed_count, failed_count,
         flaky_count, skipped_count, duration_ms, artifacts_path,
         started_at, finished_at)
       VALUES (?, ?, NULL, 'failed', 0, 1, 0, 0, 1500, '/tmp/run', ?, ?)`,
    )
    .run(runId, wfId, '2026-05-07T00:00:00Z', '2026-05-07T00:00:01Z');
  storage.db
    .prepare(
      `INSERT INTO test_results
        (id, run_id, test_name, test_file, status, duration_ms, error_message, classification_json)
       VALUES (?, ?, ?, ?, 'failed', 1500, ?, NULL)`,
    )
    .run(
      trId,
      runId,
      'auth/signup > S1: signs up',
      specRel,
      "locator.click: Timeout 5000ms exceeded.\n    waiting for getByTestId('signup-submit')\n    locator resolved to 0 elements",
    );
});

afterEach(() => {
  storage.close();
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** Page-snapshot stub returning the shared SAMPLE_HTML. */
async function snapshotStub(): Promise<{ url: string; html: string }> {
  return { url: 'https://example.com/signup', html: SAMPLE_HTML };
}

function seedHealResponse(
  llm: MockLlmClient,
  over: Partial<{
    fixKind:
      | 'selector_updated'
      | 'alternative_strategy'
      | 'wait_added'
      | 'structure_changed'
      | 'no_fix_found';
    confidence: number;
    applyRecommendation: 'auto_apply' | 'human_review' | 'do_not_apply';
    oldLocator: string;
    newLocator: string;
  }> = {},
): void {
  llm.enqueue({
    toolCalls: [
      {
        id: 't_heal',
        name: 'submit',
        input: {
          fix: {
            oldLocator: over.oldLocator ?? "page.getByTestId('signup-submit')",
            newLocator: over.newLocator ?? "page.getByTestId('submit-signup')",
            fixKind: over.fixKind ?? 'selector_updated',
            confidence: over.confidence ?? 0.94,
            reasoning:
              'The expected testid is absent; submit-signup is the obvious replacement based on the current HTML.',
            candidatesConsidered: [],
          },
          patchPreview: 'diff…',
          applyRecommendation: over.applyRecommendation ?? 'auto_apply',
          selfReportedConfidence: over.confidence ?? 0.94,
        },
      },
    ],
  });
}

/** Mock-playwright adapter that simulates a green re-run after the patch. */
function makeReRunAdapter(reportFixture: string, exitCode: number): PlaywrightSubprocessAdapter {
  const audit = new AuditLogger(storage.db);
  const adapter = new PlaywrightSubprocessAdapter({ storage, auditLogger: audit });
  const original = adapter.run.bind(adapter);
  adapter.run = async (opts) => {
    const env = {
      QAIRA_MOCK_PLAYWRIGHT_REPORT: path.join(fixturesRoot, reportFixture),
      QAIRA_MOCK_PLAYWRIGHT_EXIT: String(exitCode),
      QAIRA_MOCK_PLAYWRIGHT_OUTPUT_MODE: 'file',
    };
    const restore: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(env)) {
      restore[k] = process.env[k];
      process.env[k] = v;
    }
    try {
      return await original({ ...opts, command: ['node', mockScript] });
    } finally {
      for (const [k, v] of Object.entries(restore)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };
  return adapter;
}

// ── Argument validation ─────────────────────────────────────────────

describe('runFix — argument validation', () => {
  it('rejects an uninitialised project (.qaira/ missing)', async () => {
    const otherDir = mkdtempSync(path.join(tmpdir(), 'qaira-fix-uninit-'));
    try {
      const result = await runFix({ cwd: otherDir });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.fix.not_initialized');
    } finally {
      rmSync(otherDir, { recursive: true, force: true });
    }
  });

  it('errors when no target and no --last-failure', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runFix({ cwd: tmpDir, storage });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.fix.no_target');
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('errors when target file has no recorded failure', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runFix({
        cwd: tmpDir,
        storage,
        target: 'tests/never/run.spec.ts',
      });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.fix.no_target');
      expect(result.error?.message).toMatch(/no failed test_results row/);
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('errors when capturePageSnapshot is not provided (W5-T4 follow-up)', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runFix({
        cwd: tmpDir,
        storage,
        target: 'tests/auth/signup.spec.ts',
        // The key check passes; the model is never reached.
        llm: new MockLlmClient(),
        // Default capturePageSnapshot returns null → tool error.
      });
      expect(result.exitCode).toBe(ExitCode.TOOL_ERROR);
      expect(result.error?.code).toBe('qaira.fix.snapshot_unavailable');
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// ── Happy path: --auto applies + re-runs green ──────────────────────

describe('runFix — --auto happy path', () => {
  it('applies the patch + re-runs the test + exits SUCCESS', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const llm = new MockLlmClient();
      seedHealResponse(llm);
      const adapter = makeReRunAdapter('report-heal-target-passed.json', 0);
      const result = await runFix({
        cwd: tmpDir,
        storage,
        llm,
        target: 'tests/auth/signup.spec.ts',
        auto: true,
        capturePageSnapshot: snapshotStub,
        executionAdapter: adapter,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.heal?.fix.fixKind).toBe('selector_updated');
      expect(result.apply?.applied).toBe(true);
      expect(result.validation?.status).toBe('passed');
      expect(result.reverified).toBe(true);
      expect(result.healingEvidence?.manifest.verdict).toBe('verified');
      expect(result.healingEvidence?.manifest.supersedesEvidenceId).not.toBeNull();
      expect(result.healingEvidence?.manifest.reruns).toHaveLength(1);
      const evidenceArtifacts = storage.db
        .prepare(
          "SELECT path FROM artifacts WHERE workflow_id = ? AND type = 'HealingEvidence' ORDER BY created_at",
        )
        .all(result.workflowId) as Array<{ path: string }>;
      expect(evidenceArtifacts).toHaveLength(2);
      expect(
        JSON.parse(readFileSync(path.join(tmpDir, evidenceArtifacts[0]!.path), 'utf-8')),
      ).toMatchObject({
        verdict: 'pending_reverification',
      });

      // File on disk now contains the new locator.
      const written = readFileSync(path.join(tmpDir, 'tests/auth/signup.spec.ts'), 'utf-8');
      expect(written).toContain("page.getByTestId('submit-signup')");
      expect(written).not.toContain("page.getByTestId('signup-submit')");
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('audits artifact.updated with the locator swap', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const llm = new MockLlmClient();
      seedHealResponse(llm);
      const result = await runFix({
        cwd: tmpDir,
        storage,
        llm,
        target: 'tests/auth/signup.spec.ts',
        auto: true,
        capturePageSnapshot: snapshotStub,
        executionAdapter: makeReRunAdapter('report-heal-target-passed.json', 0),
      });
      const row = storage.db
        .prepare(
          "SELECT payload_json FROM audit_log WHERE workflow_id = ? AND event = 'artifact.updated'",
        )
        .get(result.workflowId) as { payload_json: string };
      const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      expect(payload['oldLocator']).toBe("page.getByTestId('signup-submit')");
      expect(payload['newLocator']).toBe("page.getByTestId('submit-signup')");
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('rejects a new semantic error before writing or invoking Playwright', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const llm = new MockLlmClient();
      seedHealResponse(llm, { newLocator: 'page.getByRole(missingRole)' });
      const run = vi.fn();
      const before = readFileSync(path.join(tmpDir, 'tests/auth/signup.spec.ts'), 'utf-8');
      const result = await runFix({
        cwd: tmpDir,
        storage,
        llm,
        target: 'tests/auth/signup.spec.ts',
        auto: true,
        capturePageSnapshot: snapshotStub,
        executionAdapter: { run } as unknown as PlaywrightSubprocessAdapter,
      });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.generation.validation_failed');
      expect(result.validation?.status).toBe('failed');
      expect(result.validation?.diagnostics.some((item) => item.code.endsWith('2304'))).toBe(true);
      expect(run).not.toHaveBeenCalled();
      expect(readFileSync(path.join(tmpDir, 'tests/auth/signup.spec.ts'), 'utf-8')).toBe(before);
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('reports an unsafe non-locator proposal as a stable user error', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const llm = new MockLlmClient();
      seedHealResponse(llm, { newLocator: 'page.goto(123)' });
      const run = vi.fn();
      const before = readFileSync(path.join(tmpDir, 'tests/auth/signup.spec.ts'), 'utf-8');
      const result = await runFix({
        cwd: tmpDir,
        storage,
        llm,
        target: 'tests/auth/signup.spec.ts',
        auto: true,
        capturePageSnapshot: snapshotStub,
        executionAdapter: { run } as unknown as PlaywrightSubprocessAdapter,
      });

      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.fix.apply_rejected');
      expect(result.apply?.reason).toBe('semantic_guard_failed');
      expect(run).not.toHaveBeenCalled();
      expect(readFileSync(path.join(tmpDir, 'tests/auth/signup.spec.ts'), 'utf-8')).toBe(before);
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// ── --dry-run: never writes ────────────────────────────────────────

describe('runFix — --dry-run', () => {
  // Defect 21: a verified dry run is a success (0), not a blocked gate (2).
  it('exits SUCCESS (0) and leaves the file untouched', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const llm = new MockLlmClient();
      seedHealResponse(llm);
      const before = readFileSync(path.join(tmpDir, 'tests/auth/signup.spec.ts'), 'utf-8');
      const result = await runFix({
        cwd: tmpDir,
        storage,
        llm,
        target: 'tests/auth/signup.spec.ts',
        dryRun: true,
        capturePageSnapshot: snapshotStub,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.apply?.applied).toBe(false);
      // dry-run reason is null on a successful preview.
      expect(result.apply?.reason).toBeNull();
      expect(result.apply?.newContents).toContain("page.getByTestId('submit-signup')");

      // File on disk untouched.
      const after = readFileSync(path.join(tmpDir, 'tests/auth/signup.spec.ts'), 'utf-8');
      expect(after).toBe(before);

      // No audit either.
      const count = storage.db
        .prepare(
          "SELECT COUNT(*) as c FROM audit_log WHERE workflow_id = ? AND event = 'artifact.updated'",
        )
        .get(result.workflowId) as { c: number };
      expect(count.c).toBe(0);
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('exits USER_ERROR (1) when the proposed patch does not apply', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const llm = new MockLlmClient();
      // The old locator is not in the test file, so the patch cannot be applied.
      seedHealResponse(llm, { oldLocator: "page.getByTestId('not-in-this-file')" });
      const before = readFileSync(path.join(tmpDir, 'tests/auth/signup.spec.ts'), 'utf-8');
      const result = await runFix({
        cwd: tmpDir,
        storage,
        llm,
        target: 'tests/auth/signup.spec.ts',
        dryRun: true,
        capturePageSnapshot: snapshotStub,
      });
      expect(result.apply?.reason).not.toBeNull();
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(readFileSync(path.join(tmpDir, 'tests/auth/signup.spec.ts'), 'utf-8')).toBe(before);
      // History shows the rejection, not "succeeded" (OpenAI live run).
      const wf = storage.db
        .prepare('SELECT status, blocked_reason FROM workflows WHERE id = ?')
        .get(result.workflowId) as { status: string; blocked_reason: string | null };
      expect(wf.status).toBe('failed');
      expect(wf.blocked_reason ?? '').toMatch(/not present|not-in-this-file/);
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('exits USER_ERROR (1) when no fix could be proposed', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const llm = new MockLlmClient();
      seedHealResponse(llm, { fixKind: 'no_fix_found', applyRecommendation: 'do_not_apply' });
      const result = await runFix({
        cwd: tmpDir,
        storage,
        llm,
        target: 'tests/auth/signup.spec.ts',
        dryRun: true,
        capturePageSnapshot: snapshotStub,
      });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// ── --last-failure ─────────────────────────────────────────────────

describe('runFix — --last-failure', () => {
  it('finds the most recent failure across files', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const llm = new MockLlmClient();
      seedHealResponse(llm);
      const result = await runFix({
        cwd: tmpDir,
        storage,
        llm,
        lastFailure: true,
        auto: true,
        capturePageSnapshot: snapshotStub,
        executionAdapter: makeReRunAdapter('report-heal-target-passed.json', 0),
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.targetTestResultId).toBeDefined();
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// ── no_fix_found path ──────────────────────────────────────────────

describe('runFix — no_fix_found', () => {
  it('exits USER_ERROR (1) and does not modify the file', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const llm = new MockLlmClient();
      seedHealResponse(llm, {
        fixKind: 'no_fix_found',
        confidence: 0.4,
        applyRecommendation: 'do_not_apply',
        // For no_fix_found shape both old and new are typically equal.
        newLocator: "page.getByTestId('signup-submit')",
      });
      const before = readFileSync(path.join(tmpDir, 'tests/auth/signup.spec.ts'), 'utf-8');
      const result = await runFix({
        cwd: tmpDir,
        storage,
        llm,
        target: 'tests/auth/signup.spec.ts',
        auto: true, // even with --auto, no_fix_found never applies
        capturePageSnapshot: snapshotStub,
      });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.heal?.fix.fixKind).toBe('no_fix_found');
      expect(result.apply).toBeUndefined();

      // File untouched.
      expect(readFileSync(path.join(tmpDir, 'tests/auth/signup.spec.ts'), 'utf-8')).toBe(before);
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// OpenAI live run (O7): an identical "fix" was offered, and a refused apply
// printed its reason twice (progress line + command error).
describe('runFix — proposals that cannot be applied', () => {
  it('treats an identical locator as no fix', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const llm = new MockLlmClient();
      seedHealResponse(llm, { newLocator: "page.getByTestId('signup-submit')" });
      const result = await runFix({
        cwd: tmpDir,
        storage,
        llm,
        target: 'tests/auth/signup.spec.ts',
        auto: true,
        capturePageSnapshot: snapshotStub,
      });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.apply).toBeUndefined();
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('prints a refused apply reason once, as the command error', async () => {
    const chunks: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
      chunks.push(String(c));
      return true;
    });
    try {
      const llm = new MockLlmClient();
      seedHealResponse(llm, {
        fixKind: 'wait_added',
        newLocator: "await expect(page.getByTestId('submit-signup')).toBeVisible()",
      });
      const result = await runFix({
        cwd: tmpDir,
        storage,
        llm,
        target: 'tests/auth/signup.spec.ts',
        auto: true,
        capturePageSnapshot: snapshotStub,
      });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      const reason = result.error?.message ?? '';
      expect(reason).not.toBe('');
      expect(chunks.join('')).toContain('Apply rejected');
      expect(chunks.join('')).not.toContain(reason);
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// ── Mode-based gating (LITE without --auto queues for review) ──────

describe('runFix — mode gating', () => {
  it('LITE mode without --auto queues the fix (exit 2) instead of applying', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const llm = new MockLlmClient();
      seedHealResponse(llm); // 0.94 confidence, auto_apply recommendation
      const before = readFileSync(path.join(tmpDir, 'tests/auth/signup.spec.ts'), 'utf-8');
      const result = await runFix({
        cwd: tmpDir,
        storage,
        llm,
        target: 'tests/auth/signup.spec.ts',
        mode: 'LITE',
        // auto: false / undefined
        capturePageSnapshot: snapshotStub,
      });
      expect(result.exitCode).toBe(ExitCode.GATE_BLOCKED);
      expect(result.apply).toBeUndefined();
      // File untouched.
      expect(readFileSync(path.join(tmpDir, 'tests/auth/signup.spec.ts'), 'utf-8')).toBe(before);
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('TRUST mode auto-applies when conf > 0.85 + skill says auto_apply', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const llm = new MockLlmClient();
      seedHealResponse(llm); // 0.94 + auto_apply
      const result = await runFix({
        cwd: tmpDir,
        storage,
        llm,
        target: 'tests/auth/signup.spec.ts',
        mode: 'TRUST',
        capturePageSnapshot: snapshotStub,
        executionAdapter: makeReRunAdapter('report-heal-target-passed.json', 0),
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.apply?.applied).toBe(true);
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('TRUST mode with low confidence still queues (no auto-apply)', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const llm = new MockLlmClient();
      seedHealResponse(llm, {
        confidence: 0.7,
        applyRecommendation: 'human_review',
      });
      const result = await runFix({
        cwd: tmpDir,
        storage,
        llm,
        target: 'tests/auth/signup.spec.ts',
        mode: 'TRUST',
        capturePageSnapshot: snapshotStub,
      });
      expect(result.exitCode).toBe(ExitCode.GATE_BLOCKED);
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// ── Queued fixes in the unified review queue (v0.6 review records) ─

describe('runFix — queued fixes are review records', () => {
  const SPEC = 'tests/auth/signup.spec.ts';

  async function queueFix(): Promise<{ workflowId: string; reviewId: string }> {
    const llm = new MockLlmClient();
    seedHealResponse(llm);
    const result = await runFix({
      cwd: tmpDir,
      storage,
      llm,
      target: SPEC,
      mode: 'LITE',
      capturePageSnapshot: snapshotStub,
    });
    expect(result.exitCode).toBe(ExitCode.GATE_BLOCKED);
    const [record] = new ReviewRecordsRepository(storage.db).listPending({ kind: 'heal' });
    return { workflowId: result.workflowId!, reviewId: record!.id };
  }

  it('queues the exact proposal, waits for review, and applies it when approved', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const { workflowId, reviewId } = await queueFix();
      const workflows = new WorkflowsRepository(storage.db);
      expect(workflows.findById(workflowId)?.status).toBe('blocked');
      const listed = await runReview({ cwd: tmpDir, storage, list: true, kind: 'heal' });
      expect(listed.queue).toEqual([
        expect.objectContaining({ reviewId, kind: 'heal', workflowId, subjectId: workflowId }),
      ]);

      const reviewed = await runReview({
        cwd: tmpDir,
        storage,
        approve: reviewId,
        reason: 'matches the new markup',
        fixDeps: {
          capturePageSnapshot: snapshotStub,
          executionAdapter: makeReRunAdapter('report-heal-target-passed.json', 0),
        },
      });
      expect(reviewed.exitCode).toBe(ExitCode.SUCCESS);
      expect(reviewed.decisions).toEqual([
        { gateId: workflowId, action: 'approve', kind: 'heal', reviewId },
      ]);
      expect(readFileSync(path.join(tmpDir, SPEC), 'utf-8')).toContain(
        "getByTestId('submit-signup')",
      );
      expect(workflows.findById(workflowId)?.status).toBe('succeeded');
      expect(new ReviewRecordsRepository(storage.db).findById(reviewId)).toMatchObject({
        status: 'approved',
        decidedBy: 'human',
        reason: 'matches the new markup',
      });
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('rejecting leaves the file alone and closes the fix', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const before = readFileSync(path.join(tmpDir, SPEC), 'utf-8');
      const { workflowId, reviewId } = await queueFix();
      const reviewed = await runReview({ cwd: tmpDir, storage, reject: workflowId });
      expect(reviewed.exitCode).toBe(ExitCode.SUCCESS);
      expect(readFileSync(path.join(tmpDir, SPEC), 'utf-8')).toBe(before);
      expect(new WorkflowsRepository(storage.db).findById(workflowId)).toMatchObject({
        status: 'failed',
      });
      expect(new ReviewRecordsRepository(storage.db).findById(reviewId)?.status).toBe('rejected');
      expect((await runReview({ cwd: tmpDir, storage, list: true })).queue).toEqual([]);
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('refuses an approval when the file changed after the fix was proposed', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const { workflowId, reviewId } = await queueFix();
      const edited = readFileSync(path.join(tmpDir, SPEC), 'utf-8') + '\n// edited by hand\n';
      writeFileSync(path.join(tmpDir, SPEC), edited);
      const reviewed = await runReview({ cwd: tmpDir, storage, approve: reviewId });
      expect(reviewed.decisions).toEqual([]);
      expect(readFileSync(path.join(tmpDir, SPEC), 'utf-8')).toBe(edited);
      const record = new ReviewRecordsRepository(storage.db).findById(reviewId)!;
      expect(record.status).toBe('pending');
      expect(record.supersededAt).not.toBeNull();
      expect(new WorkflowsRepository(storage.db).findById(workflowId)?.status).toBe('failed');
      // And applying it directly is refused the same way.
      const direct = await runFix({ cwd: tmpDir, storage, approvedReviewId: reviewId });
      expect(direct.error?.code).toBe('qaira.fix.review_not_approved');
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('records an --auto apply as an approval of that proposal', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const llm = new MockLlmClient();
      seedHealResponse(llm);
      const result = await runFix({
        cwd: tmpDir,
        storage,
        llm,
        target: SPEC,
        auto: true,
        capturePageSnapshot: snapshotStub,
        executionAdapter: makeReRunAdapter('report-heal-target-passed.json', 0),
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(
        new ReviewRecordsRepository(storage.db).currentForSubject('heal', result.workflowId!),
      ).toMatchObject({ status: 'approved', decidedBy: 'user:--auto' });
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// ── Re-run that fails after the patch ──────────────────────────────

// Defect 13: an unrelated failure in the same file must not undo a correct heal.
describe('runFix — heal verified on the healed test alone', () => {
  it('keeps the heal when only an unrelated test in the same file fails', async () => {
    const chunks: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
      chunks.push(typeof c === 'string' ? c : c.toString('utf-8'));
      return true;
    });
    try {
      const llm = new MockLlmClient();
      seedHealResponse(llm);
      const adapter = makeReRunAdapter('report-heal-target-passed-unrelated-failed.json', 1);
      const runSpy = vi.spyOn(adapter, 'run');
      const result = await runFix({
        cwd: tmpDir,
        storage,
        llm,
        target: 'tests/auth/signup.spec.ts',
        auto: true,
        capturePageSnapshot: snapshotStub,
        executionAdapter: adapter,
      });

      // Re-run targets the healed test: exact file + a grep on its title.
      const rerunOpts = runSpy.mock.calls[0]![0];
      expect(rerunOpts.files?.map((f) => f.split(path.sep).join('/'))).toEqual([
        'tests/auth/signup.spec.ts',
      ]);
      expect(rerunOpts.pattern).toBeUndefined();
      const grepAt = rerunOpts.extraArgs!.indexOf('--grep');
      expect(grepAt).toBeGreaterThanOrEqual(0);
      expect(new RegExp(rerunOpts.extraArgs![grepAt + 1]!).test('S1: signs up')).toBe(true);

      // The heal is kept and reported as verified.
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.reverified).toBe(true);
      expect(result.rolledBack).toBeUndefined();
      expect(result.healingEvidence?.manifest.verdict).toBe('verified');
      expect(result.healingEvidence?.manifest.testName).toBe('auth/signup > S1: signs up');
      const spec = readFileSync(path.join(tmpDir, 'tests/auth/signup.spec.ts'), 'utf-8');
      expect(spec).toContain("page.getByTestId('submit-signup')");

      // Summary: the healed test passed; the other failure is called out as unrelated.
      const out = chunks.join('');
      expect(out).toContain('healed test passed: auth/signup > S1: signs up');
      expect(out).toMatch(/unrelated.*auth\/signup > S2: dashboard shows greeting/s);
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('fails verification when the healed test did not run', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const llm = new MockLlmClient();
      seedHealResponse(llm);
      const result = await runFix({
        cwd: tmpDir,
        storage,
        llm,
        target: 'tests/auth/signup.spec.ts',
        auto: true,
        capturePageSnapshot: snapshotStub,
        // A green report that does not contain the healed test.
        executionAdapter: makeReRunAdapter('report-all-passed.json', 0),
      });
      expect(result.reverified).toBe(false);
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.rolledBack).toBe(true);
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

describe('runFix — re-run still failing', () => {
  it('exits USER_ERROR (1) when the re-run reports failures', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const llm = new MockLlmClient();
      seedHealResponse(llm);
      const result = await runFix({
        cwd: tmpDir,
        storage,
        llm,
        target: 'tests/auth/signup.spec.ts',
        auto: true,
        capturePageSnapshot: snapshotStub,
        executionAdapter: makeReRunAdapter('report-heal-target-failed.json', 1),
      });
      // Patch was applied (reverified might be false).
      expect(result.apply?.applied).toBe(true);
      expect(result.reverified).toBe(false);
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      // Rollback: the spec must be restored to its pre-patch contents so a
      // heal that didn't work doesn't leave a wrong locator behind.
      expect(result.rolledBack).toBe(true);
      expect(result.healingEvidence?.manifest.verdict).toBe('verification_failed_rolled_back');
      expect(result.healingEvidence?.manifest.rollback).toMatchObject({ performed: true });
      const restored = readFileSync(path.join(tmpDir, 'tests/auth/signup.spec.ts'), 'utf-8');
      expect(restored).toContain("page.getByTestId('signup-submit')"); // original
      expect(restored).not.toContain("page.getByTestId('submit-signup')"); // patched-away
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('--keep-failed-patch leaves the (failed) patch on disk, no rollback', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const llm = new MockLlmClient();
      seedHealResponse(llm);
      const result = await runFix({
        cwd: tmpDir,
        storage,
        llm,
        target: 'tests/auth/signup.spec.ts',
        auto: true,
        keepFailedPatch: true,
        capturePageSnapshot: snapshotStub,
        executionAdapter: makeReRunAdapter('report-heal-target-failed.json', 1),
      });
      expect(result.reverified).toBe(false);
      expect(result.rolledBack).toBeUndefined();
      expect(result.healingEvidence?.manifest.verdict).toBe('verification_failed_patch_retained');
      const kept = readFileSync(path.join(tmpDir, 'tests/auth/signup.spec.ts'), 'utf-8');
      expect(kept).toContain("page.getByTestId('submit-signup')"); // patch kept
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('preserves a manual edit made during re-verification instead of rolling it back', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const llm = new MockLlmClient();
      seedHealResponse(llm);
      const adapter = makeReRunAdapter('report-heal-target-failed.json', 1);
      const run = adapter.run.bind(adapter);
      adapter.run = async (opts) => {
        const result = await run(opts);
        const spec = path.join(tmpDir, 'tests/auth/signup.spec.ts');
        writeFileSync(spec, `${readFileSync(spec, 'utf-8')}// manual edit\n`, 'utf-8');
        return result;
      };
      const result = await runFix({
        cwd: tmpDir,
        storage,
        llm,
        target: 'tests/auth/signup.spec.ts',
        auto: true,
        capturePageSnapshot: snapshotStub,
        executionAdapter: adapter,
      });

      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.rolledBack).toBeUndefined();
      expect(result.healingEvidence?.manifest.verdict).toBe('verification_failed_patch_retained');
      const kept = readFileSync(path.join(tmpDir, 'tests/auth/signup.spec.ts'), 'utf-8');
      expect(kept).toContain("page.getByTestId('submit-signup')");
      expect(kept).toContain('// manual edit');
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// ── Pure-function unit tests ────────────────────────────────────────

describe('decideApplyAction', () => {
  const baseHeal = (
    over: Partial<{
      fixKind:
        | 'selector_updated'
        | 'alternative_strategy'
        | 'wait_added'
        | 'structure_changed'
        | 'no_fix_found';
      confidence: number;
      apply: 'auto_apply' | 'human_review' | 'do_not_apply';
    }> = {},
  ) =>
    ({
      fix: {
        oldLocator: 'a',
        newLocator: 'b',
        fixKind: over.fixKind ?? 'selector_updated',
        confidence: over.confidence ?? 0.9,
        reasoning: 'r',
        candidatesConsidered: [],
      },
      patchPreview: '',
      applyRecommendation: over.apply ?? 'auto_apply',
      selfReportedConfidence: over.confidence ?? 0.9,
    }) as const;

  it('--dry-run wins over everything', () => {
    expect(decideApplyAction({ heal: baseHeal(), mode: 'TRUST', auto: true, dryRun: true })).toBe(
      'dry_run',
    );
  });

  it('--auto applies regardless of mode + recommendation', () => {
    expect(
      decideApplyAction({
        heal: baseHeal({ apply: 'human_review' }),
        mode: 'LITE',
        auto: true,
        dryRun: false,
      }),
    ).toBe('apply');
  });

  it('TRUST + conf>0.85 + auto_apply → apply', () => {
    expect(
      decideApplyAction({
        heal: baseHeal({ confidence: 0.9, apply: 'auto_apply' }),
        mode: 'TRUST',
        auto: false,
        dryRun: false,
      }),
    ).toBe('apply');
  });

  it('TRUST + conf=0.85 (boundary) → queue (strict >)', () => {
    expect(
      decideApplyAction({
        heal: baseHeal({ confidence: 0.85, apply: 'auto_apply' }),
        mode: 'TRUST',
        auto: false,
        dryRun: false,
      }),
    ).toBe('queue');
  });

  it('TRUST + conf>0.85 but skill says human_review → queue', () => {
    expect(
      decideApplyAction({
        heal: baseHeal({ confidence: 0.9, apply: 'human_review' }),
        mode: 'TRUST',
        auto: false,
        dryRun: false,
      }),
    ).toBe('queue');
  });

  it('LITE without --auto always queues', () => {
    expect(
      decideApplyAction({
        heal: baseHeal({ confidence: 1, apply: 'auto_apply' }),
        mode: 'LITE',
        auto: false,
        dryRun: false,
      }),
    ).toBe('queue');
  });

  it('no_fix_found never applies', () => {
    expect(
      decideApplyAction({
        heal: baseHeal({ fixKind: 'no_fix_found', confidence: 1, apply: 'do_not_apply' }),
        mode: 'TRUST',
        auto: true,
        dryRun: false,
      }),
    ).toBe('queue');
  });
});

describe('extractLocatorFromError', () => {
  it.each<[string, string | null]>([
    [
      "locator.click: Timeout 5000ms exceeded.\n    waiting for getByTestId('signup-submit')\n    locator resolved to 0 elements",
      "page.getByTestId('signup-submit')",
    ],
    ["page.locator('.foo').click: Timeout exceeded", "page.locator('.foo')"],
    ['no locator hint here', null],
  ])('extracts from %j', (errorMessage, expected) => {
    expect(extractLocatorFromError(errorMessage)).toBe(expected);
  });
});

describe('fix --help', () => {
  it('documents the exit codes, including --dry-run', async () => {
    const { buildProgram } = await import('../../../src/index.js');
    const fix = buildProgram().commands.find((c) => c.name() === 'fix')!;
    let out = '';
    fix.configureOutput({ writeOut: (s) => (out += s), writeErr: (s) => (out += s) });
    fix.outputHelp();
    expect(out).toMatch(/0\s+fix applied .*--dry-run\) a valid patch/);
    expect(out).toMatch(/2\s+patch proposed but waiting for review/);
  });
});

// Live test H4: generated suites keep locators in page objects, and results
// are stored relative to Playwright's testDir while `run` prints the
// project-relative path in its `qaira fix …` hint.
describe('runFix — page objects and the path `run` prints', () => {
  const PO = `export class SignupPage {
  readonly submit: unknown;
  constructor(page: { getByTestId(id: string): unknown }) {
    this.submit = page.getByTestId('signup-submit');
  }
}
`;
  const PO_SPEC = `import { test, expect } from '@playwright/test';
import { SignupPage } from './pages/SignupPage.po';

test('S1: signs up', async ({ page }) => {
  await page.goto('/signup');
  const signup = new SignupPage(page);
  expect(signup.submit).toBeTruthy();
});
`;

  it('patches the page object that defines the locator and shows it to the model', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      mkdirSync(path.join(tmpDir, 'tests/auth/pages'), { recursive: true });
      writeFileSync(path.join(tmpDir, 'tests/auth/pages/SignupPage.po.ts'), PO);
      writeFileSync(path.join(tmpDir, 'tests/auth/signup.spec.ts'), PO_SPEC);
      const llm = new MockLlmClient();
      seedHealResponse(llm);
      const result = await runFix({
        cwd: tmpDir,
        storage,
        llm,
        target: 'tests/auth/signup.spec.ts',
        auto: true,
        capturePageSnapshot: snapshotStub,
        executionAdapter: makeReRunAdapter('report-heal-target-passed.json', 0),
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(llm.lastCall()?.opts.userPrompt).toContain('--- tests/auth/pages/SignupPage.po.ts');
      expect(
        readFileSync(path.join(tmpDir, 'tests/auth/pages/SignupPage.po.ts'), 'utf-8'),
      ).toContain("page.getByTestId('submit-signup')");
      expect(readFileSync(path.join(tmpDir, 'tests/auth/signup.spec.ts'), 'utf-8')).toBe(PO_SPEC);
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('finds a result stored relative to the test directory from the project-relative path', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      storage.db.prepare("UPDATE test_results SET test_file = 'auth/signup.spec.ts'").run();
      const llm = new MockLlmClient();
      seedHealResponse(llm);
      const result = await runFix({
        cwd: tmpDir,
        storage,
        llm,
        target: 'tests/auth/signup.spec.ts',
        dryRun: true,
        capturePageSnapshot: snapshotStub,
      });
      expect(result.error?.code).not.toBe('qaira.fix.no_target');
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// OpenAI live run (O19): a test name passed as the target was answered with
// "run `qaira run <name>` first", which cannot work.
describe('runFix — a target that is not a file', () => {
  it('says to pass the spec path with --scenario', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runFix({
        cwd: tmpDir,
        storage,
        llm: new MockLlmClient(),
        target: 'S1: user signs up',
        capturePageSnapshot: snapshotStub,
      });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.message).toMatch(/is not a spec file/);
      expect(result.error?.message).toMatch(/--scenario/);
      expect(result.error?.message).not.toMatch(/qaira run S1/);
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// OpenAI live run (O11): `fix` healed against app.baseUrl only; the page the
// test failed on (often behind a login) never reached the model.
describe('runFix — the page at failure', () => {
  it("passes Playwright's error-context page snapshot to heal.locator", async () => {
    const out = path.join(tmpDir, 'test-results', 'auth-signup-S1-signs-up');
    mkdirSync(out, { recursive: true });
    writeFileSync(
      path.join(out, 'error-context.md'),
      '# Test info\n\n- Name: auth/signup >> S1: signs up\n\n```yaml\n- button "Create account"\n```\n',
    );
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const llm = new MockLlmClient();
      seedHealResponse(llm);
      await runFix({
        cwd: tmpDir,
        storage,
        llm,
        target: 'tests/auth/signup.spec.ts',
        dryRun: true,
        capturePageSnapshot: snapshotStub,
      });
      expect(llm.allCalls()[0]!.opts.userPrompt).toContain('- button "Create account"');
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});
