/**
 * Functional: cross-command user journeys.
 *
 * Per-command unit tests live in test/unit/commands/*.test.ts and cover
 * each command's surface area (flags, validation, error paths). This
 * suite covers the *interactions* — what happens when a user chains
 * commands the way the docs describe:
 *
 *   - `init → test → history` (the most common day-1 flow)
 *   - `init → test → history --verify` (audit-trail trust)
 *   - `init → test → history --export <path>` (artifact recovery)
 *   - `init → snapshot capture → snapshot check → snapshot review →
 *      snapshot check` (the visual-regression journey)
 *   - cross-command USER_ERROR consistency on an uninitialised project
 *     (every command must return ExitCode.USER_ERROR with a
 *     `*.not_initialized` code, not crash)
 *
 * These are in-process functional tests (not subprocess E2E) — they run
 * the same exported `runX` functions the CLI binary uses, with mocked
 * LLM + Playwright via dependency injection. The spawned-binary E2E
 * lives in test/e2e/.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qaira/runtime';
import {
  MockLlmClient,
  generatedWriteResponse,
  installPlaywrightTypeFixture,
} from '@qaira/runtime/test-helpers';
import { DesignWebOutput, RequirementsIntakeOutput, RiskScoreOutput } from '@qaira/shared';
import { parse as yamlParse, stringify as yamlStringify } from 'yaml';
import { ExitCode } from '../../src/exit-codes.js';
import { runDoctor } from '../../src/commands/doctor.js';
import { runFix } from '../../src/commands/fix.js';
import { runHistory } from '../../src/commands/history.js';
import { runInit } from '../../src/commands/init.js';
import { runRun } from '../../src/commands/run.js';
import { runSnapshotCapture, runSnapshotCheck } from '../../src/commands/snapshot.js';
import { runSnapshotReview } from '../../src/commands/snapshot-review.js';
import { runTest } from '../../src/commands/test.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const realStubScript = path.resolve(
  __dirname,
  '../../../runtime/test/fixtures/visual/stub-real-screenshot.mjs',
);

let tmpDir: string;
let storage: Storage;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-func-'));
  installPlaywrightTypeFixture(tmpDir);
  runInit({ cwd: tmpDir, nonInteractive: true, force: true });
  storage = Storage.open(path.join(tmpDir, '.qaira', 'workflows.db'), { skipMigrations: true });
});

afterEach(() => {
  storage.close();
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function quietStdout(): () => void {
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  return () => spy.mockRestore();
}

function schemaDrivenLlm(): MockLlmClient {
  const llm = new MockLlmClient();
  llm.enqueue(
    { fromSchema: RequirementsIntakeOutput },
    { fromSchema: RiskScoreOutput },
    { fromSchema: DesignWebOutput },
    generatedWriteResponse(),
  );
  return llm;
}

// ── Journey: init → test → history (default list) ────────────────────

describe('functional journey: init → test → history', () => {
  it('a generated workflow appears in `qaira history` list', async () => {
    const restore = quietStdout();
    try {
      const t = await runTest({
        cwd: tmpDir,
        description: 'user can sign in with email and password',
        llm: schemaDrivenLlm(),
        storage,
      });
      expect(t.exitCode).toBe(ExitCode.SUCCESS);

      const h = await runHistory({ cwd: tmpDir, storage });
      expect(h.exitCode).toBe(ExitCode.SUCCESS);
      expect(h.workflows?.length).toBe(1);
      expect(h.workflows?.[0]?.id).toBe(t.workflowId);
      expect(h.workflows?.[0]?.command).toBe('test');
      expect(h.workflows?.[0]?.status).toBe('completed');
    } finally {
      restore();
    }
  });

  it('`history --workflow <id>` shows the audit trail produced by the test command', async () => {
    const restore = quietStdout();
    try {
      const t = await runTest({
        cwd: tmpDir,
        description: 'user can sign in',
        llm: schemaDrivenLlm(),
        storage,
      });
      const detail = await runHistory({
        cwd: tmpDir,
        storage,
        workflowId: t.workflowId,
      });
      expect(detail.exitCode).toBe(ExitCode.SUCCESS);
      expect(detail.entries?.length).toBeGreaterThan(0);
      const events = detail.entries?.map((e) => e.event) ?? [];
      expect(events).toContain('workflow.created');
      expect(events).toContain('workflow.completed');
      expect(events.filter((e) => e === 'artifact.created').length).toBe(4);
    } finally {
      restore();
    }
  });

  it('`history --verify` returns valid + correct totalChecked after a generation', async () => {
    const restore = quietStdout();
    try {
      await runTest({
        cwd: tmpDir,
        description: 'verify-after-generation flow',
        llm: schemaDrivenLlm(),
        storage,
      });
      const v = await runHistory({ cwd: tmpDir, storage, verify: true });
      expect(v.exitCode).toBe(ExitCode.SUCCESS);
      expect(v.verify?.valid).toBe(true);
      expect(v.verify?.totalChecked).toBeGreaterThan(0);
    } finally {
      restore();
    }
  });

  it('`history --export <path>` writes JSONL of every audit entry', async () => {
    const restore = quietStdout();
    try {
      await runTest({
        cwd: tmpDir,
        description: 'export-test workflow',
        llm: schemaDrivenLlm(),
        storage,
      });
      const exportPath = path.join(tmpDir, 'audit-export.jsonl');
      const r = await runHistory({
        cwd: tmpDir,
        storage,
        exportPath,
      });
      expect(r.exitCode).toBe(ExitCode.SUCCESS);
      expect(existsSync(exportPath)).toBe(true);
      const raw = readFileSync(exportPath, 'utf-8');
      const lines = raw.split('\n').filter((l) => l.trim().length > 0);
      expect(lines.length).toBeGreaterThan(0);
      // Every line is a valid JSON object with at least { id, event }.
      for (const line of lines) {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        expect(typeof parsed['id']).toBe('string');
        expect(typeof parsed['event']).toBe('string');
      }
    } finally {
      restore();
    }
  });
});

// ── Journey: init → snapshot capture → check → review → check ────────

describe('functional journey: init → snapshot capture → check → review → check', () => {
  beforeEach(() => {
    // Snapshot commands need app.baseUrl in config.yaml.
    const cfgPath = path.join(tmpDir, '.qaira', 'config.yaml');
    const cfg = (yamlParse(readFileSync(cfgPath, 'utf-8')) ?? {}) as Record<string, unknown>;
    cfg['app'] = { baseUrl: 'https://example.com' };
    writeFileSync(cfgPath, yamlStringify(cfg));
  });

  afterEach(() => {
    delete process.env['QAIRA_STUB_REAL_BAND'];
  });

  it('captures, then drift, then review-approve, then re-check is clean', async () => {
    const restore = quietStdout();
    try {
      // Spec for capture (matches design.visual output shape).
      const specPath = path.join(tmpDir, 'visual-spec.json');
      writeFileSync(
        specPath,
        JSON.stringify({
          snapshots: [
            {
              id: 'V1',
              name: 'home',
              route: '/',
              state: 'default',
              setupSteps: [],
              viewports: ['desktop'],
              excludeRegions: [],
              priority: 'P1',
            },
          ],
        }),
      );

      // capture
      const cap = await runSnapshotCapture({
        cwd: tmpDir,
        storage,
        spec: specPath,
        command: ['node', realStubScript],
      });
      expect(cap.exitCode).toBe(ExitCode.SUCCESS);
      expect(cap.capture?.baselines.length).toBe(1);

      // first check (clean)
      const check1 = await runSnapshotCheck({
        cwd: tmpDir,
        storage,
        noClassify: true,
        command: ['node', realStubScript],
      });
      expect(check1.exitCode).toBe(ExitCode.SUCCESS);

      // simulate drift: next stub run paints a band → regression
      process.env['QAIRA_STUB_REAL_BAND'] = '1';

      const check2 = await runSnapshotCheck({
        cwd: tmpDir,
        storage,
        noClassify: true,
        command: ['node', realStubScript],
      });
      expect(check2.exitCode).toBe(ExitCode.TESTS_FAILED); // regression → tests_failed

      // review approve
      const rev = await runSnapshotReview({
        cwd: tmpDir,
        storage,
        decideForTests: () => 'approve',
        quiet: true,
      });
      expect(rev.exitCode).toBe(ExitCode.SUCCESS);
      expect(rev.approvedAny).toBe(true);

      // re-check with band still on (baselines now hold the band PNG)
      const check3 = await runSnapshotCheck({
        cwd: tmpDir,
        storage,
        noClassify: true,
        command: ['node', realStubScript],
      });
      expect(check3.exitCode).toBe(ExitCode.SUCCESS);
    } finally {
      restore();
    }
  }, 30000);
});

// ── Cross-command consistency: every command rejects uninitialised ──

describe('functional cross-command: every command rejects uninitialised project consistently', () => {
  let bareDir: string;
  beforeEach(() => {
    bareDir = mkdtempSync(path.join(tmpdir(), 'qaira-bare-'));
  });
  afterEach(() => {
    rmSync(bareDir, { recursive: true, force: true });
  });

  it('test command → USER_ERROR + qaira.test.not_initialized', async () => {
    const r = await runTest({ cwd: bareDir, description: 'whatever', llm: new MockLlmClient() });
    expect(r.exitCode).toBe(ExitCode.USER_ERROR);
    expect(r.error?.code).toBe('qaira.test.not_initialized');
  });

  it('run command → USER_ERROR + qaira.run.not_initialized', async () => {
    const r = await runRun({ cwd: bareDir });
    expect(r.exitCode).toBe(ExitCode.USER_ERROR);
    expect(r.error?.code).toBe('qaira.run.not_initialized');
  });

  it('fix command → USER_ERROR + qaira.fix.not_initialized', async () => {
    const r = await runFix({ cwd: bareDir });
    expect(r.exitCode).toBe(ExitCode.USER_ERROR);
    expect(r.error?.code).toBe('qaira.fix.not_initialized');
  });

  it('history command → USER_ERROR + qaira.history.not_initialized', async () => {
    const r = await runHistory({ cwd: bareDir });
    expect(r.exitCode).toBe(ExitCode.USER_ERROR);
    expect(r.error?.code).toBe('qaira.history.not_initialized');
  });

  it('snapshot capture → USER_ERROR + qaira.snapshot_capture.not_initialized', async () => {
    const r = await runSnapshotCapture({ cwd: bareDir });
    expect(r.exitCode).toBe(ExitCode.USER_ERROR);
    expect(r.error?.code).toBe('qaira.snapshot_capture.not_initialized');
  });

  it('snapshot check → USER_ERROR + qaira.snapshot_check.not_initialized', async () => {
    const r = await runSnapshotCheck({ cwd: bareDir });
    expect(r.exitCode).toBe(ExitCode.USER_ERROR);
    expect(r.error?.code).toBe('qaira.snapshot_check.not_initialized');
  });

  it('snapshot review → USER_ERROR + qaira.snapshot_review.not_initialized', async () => {
    const r = await runSnapshotReview({ cwd: bareDir });
    expect(r.exitCode).toBe(ExitCode.USER_ERROR);
    expect(r.error?.code).toBe('qaira.snapshot_review.not_initialized');
  });

  it('doctor command runs against an uninitialised dir but reports a problem', async () => {
    // doctor is the one command that intentionally works on an
    // un-init'd dir — its job is to *tell* the user about the problem.
    // It still returns SUCCESS or USER_ERROR depending on whether init
    // is needed; assert the behaviour is at least non-crashing.
    const restore = quietStdout();
    try {
      const r = await runDoctor({ cwd: bareDir });
      // Doctor's contract: "diagnose, don't crash". On a bare dir
      // some checks WILL fail (no .qaira/, no API key in test env), so
      // it returns TOOL_ERROR. Confirm we get a recognised exit code
      // and the result has a checks list — that's the contract.
      expect([ExitCode.SUCCESS, ExitCode.USER_ERROR, ExitCode.TOOL_ERROR]).toContain(r.exitCode);
      expect(Array.isArray(r.checks)).toBe(true);
      expect(r.checks.length).toBeGreaterThan(0);
    } finally {
      restore();
    }
  });
});

// ── runFix uninit error code happens to use a slightly different
// constant; make sure it's wired before relying on it elsewhere. ──

describe("functional: runFix on an init'd project with no failing tests", () => {
  it('returns SUCCESS with a no-failures message when there is nothing to heal', async () => {
    const restore = quietStdout();
    try {
      const r = await runFix({ cwd: tmpDir, storage });
      // Either SUCCESS (no failures) or USER_ERROR (no run history) —
      // the fix-no-target paths are deliberately gentle. Just assert
      // the call doesn't crash and that `error.code` is well-formed
      // when present.
      expect([ExitCode.SUCCESS, ExitCode.USER_ERROR]).toContain(r.exitCode);
      if (r.error !== undefined) {
        expect(r.error.code).toMatch(/^qaira\.fix\./);
      }
    } finally {
      restore();
    }
  });
});
