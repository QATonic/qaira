/**
 * Integration: visual regression cycle — capture → check (clean) →
 * simulate drift → check (regression) → review (approve) → check (clean
 * again).
 *
 * Wires up REAL captureVisualBaselines + REAL runVisualCheck + REAL
 * runSnapshotReview against a real Storage + AuditLogger, with the
 * real-PNG screenshot stub from runtime/test/fixtures (writes valid
 * PNGs that pngjs can decode; pixel content is controlled per-call via
 * QAIRA_STUB_REAL_BAND env so we can simulate drift between baseline
 * and current capture without touching files manually).
 *
 * Coverage:
 *   1. Capture writes baseline rows + PNG files (white).
 *   2. Re-check with no drift (still white) → outcome=no_diff.
 *   3. Toggle the band env → next capture writes a red band → check
 *      outcome=regression and a visual_diffs row inserted.
 *   4. Snapshot review with decideForTests='approve' overwrites the
 *      baseline file with the new (band) PNG; status=approved.
 *   5. Re-check with band still on → outcome=no_diff.
 *   6. Audit chain valid throughout.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AuditLogger,
  captureVisualBaselines,
  runVisualCheck,
  Storage,
  VisualBaselinesRepository,
  VisualDiffsRepository,
} from '@qaira/runtime';
import { ulid, type VisualSnapshot } from '@qaira/shared';
import { runSnapshotReview } from '../../src/commands/snapshot-review.js';
import { runInit } from '../../src/commands/init.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const realStubScript = path.resolve(
  __dirname,
  '../../../runtime/test/fixtures/visual/stub-real-screenshot.mjs',
);

let tmpDir: string;
let storage: Storage;
let auditLogger: AuditLogger;
const VIEWPORTS = [
  { name: 'desktop', width: 80, height: 60 }, // tiny dims keep the stub fast
  { name: 'mobile', width: 60, height: 80 },
];
const SNAPSHOTS: VisualSnapshot[] = [
  {
    id: 'V1',
    name: 'home',
    route: '/',
    state: 'default',
    setupSteps: [],
    viewports: ['desktop', 'mobile'],
    excludeRegions: [],
    priority: 'P1',
  },
];

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-vis-int-'));
  runInit({ cwd: tmpDir, nonInteractive: true, force: true });
  storage = Storage.open(path.join(tmpDir, '.qaira', 'workflows.db'), {
    skipMigrations: true,
  });
  auditLogger = new AuditLogger(storage.db);
  // Default state: solid white (no band) so capture + first check agree.
  delete process.env['QAIRA_STUB_REAL_BAND'];
});

afterEach(() => {
  storage.close();
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  delete process.env['QAIRA_STUB_REAL_BAND'];
});

describe('integration: full visual regression cycle (capture → check → review → re-check)', () => {
  it('captures, detects drift, approves, and closes cleanly with audit chain valid throughout', async () => {
    const captureWfId = ulid();
    storage.db
      .prepare(
        `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
         VALUES (?, 'snapshot', '{}', 'completed', 'LITE', 'succeeded', ?, ?)`,
      )
      .run(captureWfId, '2026-05-06T00:00:00Z', '2026-05-06T00:00:01Z');

    // ── Step 1: capture baselines (white) ──
    const capture = await captureVisualBaselines({
      cwd: tmpDir,
      workflowId: captureWfId,
      baseUrl: 'https://example.com',
      snapshots: SNAPSHOTS,
      viewports: VIEWPORTS,
      storage,
      auditLogger,
      command: ['node', realStubScript],
    });
    expect(capture.baselines.length).toBe(2);
    const baselineRepo = new VisualBaselinesRepository(storage.db);
    expect(baselineRepo.list().length).toBe(2);
    for (const pair of capture.perPair) {
      expect(pair.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(auditLogger.verifyChain().valid).toBe(true);

    // ── Step 2: clean check (still white) → no_diff for every baseline ──
    const baselines = baselineRepo.list();
    const checkWf1 = ulid();
    storage.db
      .prepare(
        `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
         VALUES (?, 'snapshot', '{}', 'running', 'LITE', 'running', ?, ?)`,
      )
      .run(checkWf1, '2026-05-06T00:01:00Z', '2026-05-06T00:01:01Z');
    const checkClean = await runVisualCheck({
      cwd: tmpDir,
      workflowId: checkWf1,
      baseUrl: 'https://example.com',
      baselines,
      viewports: VIEWPORTS,
      storage,
      auditLogger,
      classify: false,
      command: ['node', realStubScript],
    });
    for (const r of checkClean.perBaseline) {
      expect(r.outcome).toBe('no_diff');
      expect(r.visualDiffId).toBeNull();
    }
    const diffRepo = new VisualDiffsRepository(storage.db);
    expect(diffRepo.listPending().length).toBe(0);

    // ── Step 3: simulate drift via env (next capture will paint a band) ──
    process.env['QAIRA_STUB_REAL_BAND'] = '1';

    // ── Step 4: drifted check → regression on every baseline ──
    const checkWf2 = ulid();
    storage.db
      .prepare(
        `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
         VALUES (?, 'snapshot', '{}', 'running', 'LITE', 'running', ?, ?)`,
      )
      .run(checkWf2, '2026-05-06T00:02:00Z', '2026-05-06T00:02:01Z');
    const checkDrift = await runVisualCheck({
      cwd: tmpDir,
      workflowId: checkWf2,
      baseUrl: 'https://example.com',
      baselines,
      viewports: VIEWPORTS,
      storage,
      auditLogger,
      classify: false,
      command: ['node', realStubScript],
    });
    for (const r of checkDrift.perBaseline) {
      expect(r.outcome).toBe('regression');
      expect(r.visualDiffId).not.toBeNull();
    }
    expect(diffRepo.listPending().length).toBe(2);

    // ── Step 5: review approve → baseline files + DB row updated ──
    const reviewResult = await runSnapshotReview({
      cwd: tmpDir,
      storage,
      decideForTests: () => 'approve',
      quiet: true,
    });
    expect(reviewResult.exitCode).toBe(0);
    expect(reviewResult.approvedAny).toBe(true);
    expect(reviewResult.decisions.length).toBe(2);
    expect(diffRepo.listPending().length).toBe(0);

    // ── Step 6: re-check with band still on; baselines now hold band PNG → no_diff ──
    const checkWf3 = ulid();
    storage.db
      .prepare(
        `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
         VALUES (?, 'snapshot', '{}', 'running', 'LITE', 'running', ?, ?)`,
      )
      .run(checkWf3, '2026-05-06T00:03:00Z', '2026-05-06T00:03:01Z');
    const refreshedBaselines = baselineRepo.list();
    const checkClosed = await runVisualCheck({
      cwd: tmpDir,
      workflowId: checkWf3,
      baseUrl: 'https://example.com',
      baselines: refreshedBaselines,
      viewports: VIEWPORTS,
      storage,
      auditLogger,
      classify: false,
      command: ['node', realStubScript],
    });
    for (const r of checkClosed.perBaseline) {
      expect(r.outcome).toBe('no_diff');
    }

    // ── Final: chain valid end-to-end ──
    expect(auditLogger.verifyChain().valid).toBe(true);
    // Four screenshot subprocesses plus pixel diffs: under a loaded full-suite
    // run on Windows this passed 30 s (30.3 s observed); use the suite default.
  }, 120_000);
});
