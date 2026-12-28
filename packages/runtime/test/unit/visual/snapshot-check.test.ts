/**
 * Unit tests for runVisualCheck. The full visual cycle (capture → check
 * → review) is tested end-to-end in
 * packages/cli/test/integration/visual-cycle.integration.test.ts; this
 * file focuses on the early-exit branches and the per-baseline outcome
 * matrix that the integration test glosses over.
 *
 * Capture is stubbed via the existing stub-real-screenshot.mjs fixture
 * (writes a valid solid-color PNG of the requested viewport size).
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ulid, type VisualBaseline } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import { Storage } from '../../../src/storage/db.js';
import { VisualBaselinesRepository } from '../../../src/storage/repositories/visual-baselines.js';
import { runVisualCheck, SnapshotCheckError } from '../../../src/visual/snapshot-check.js';
import { MockLlmClient } from '../../../src/test-helpers/mock-llm-client.js';
import type { Skill } from '../../../src/skills/types.js';

/**
 * Minimal stub of `visual.diff`. The MockLlmClient's enqueued `submit`
 * tool-call supplies the output, so verdict is whatever the test queues.
 */
const PNG_1PX =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

/** Inputs the stub's images hook saw — lets tests check the paths it was given. */
const seenImageInputs: Array<Record<string, unknown>> = [];

function stubVisualDiffSkill(
  opts: { withImages?: boolean; confidence?: number } = {},
): Skill<unknown, unknown> {
  return {
    ...(opts.withImages === true
      ? {
          images: (_ctx: unknown, input: unknown) => {
            seenImageInputs.push(input as Record<string, unknown>);
            return [{ label: 'baseline', mediaType: 'image/png' as const, data: PNG_1PX }];
          },
        }
      : {}),
    id: 'visual.diff',
    phase: 'SPECIALIZED',
    description: 'stub visual.diff',
    modelTier: 2,
    inputSchema: z.unknown() as unknown as Skill<unknown, unknown>['inputSchema'],
    outputSchema: z.record(z.string(), z.unknown()) as unknown as Skill<
      unknown,
      unknown
    >['outputSchema'],
    allowedTools: [],
    systemPrompt: () => 'stub',
    userPrompt: () => 'stub',
    confidenceFn: () => opts.confidence ?? 0.9,
  };
}

function enqueueVerdict(llm: MockLlmClient, verdict: string): void {
  llm.enqueue({
    toolCalls: [
      {
        id: `t-${verdict}`,
        name: 'submit',
        input: {
          classification: {
            verdict,
            confidence: 0.9,
            reasoning: 'r',
            affectedAreas: ['header'],
            suggestedAction: verdict === 'intentional' ? 'auto_update_baseline' : 'human_review',
          },
          selfReportedConfidence: 0.9,
        },
      },
    ],
  });
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const stubScript = path.resolve(__dirname, '../../fixtures/visual/stub-real-screenshot.mjs');

let tmpDir: string;
let storage: Storage;
let auditLogger: AuditLogger;
let baselineRepo: VisualBaselinesRepository;
let workflowId: string;

const VIEWPORTS = [
  { name: 'desktop', width: 60, height: 40 }, // tiny dims keep the stub fast
];

function makeBaselineRow(overrides: Partial<VisualBaseline> = {}): VisualBaseline {
  return {
    id: ulid(),
    snapshotId: 'V1',
    name: 'home',
    route: '/',
    state: null,
    viewport: 'desktop',
    imagePath: '.qaira/baselines/desktop/home.png',
    approvedAt: '2026-05-09T00:00:00Z',
    approvedBy: 'system:auto-approved',
    workflowId,
    ...overrides,
  };
}

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-snapcheck-'));
  storage = Storage.open(':memory:');
  workflowId = ulid();
  storage.db
    .prepare(
      `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'test', '{}', 'running', 'LITE', 'running', ?, ?)`,
    )
    .run(workflowId, '2026-05-09T00:00:00Z', '2026-05-09T00:00:00Z');
  auditLogger = new AuditLogger(storage.db);
  baselineRepo = new VisualBaselinesRepository(storage.db);
});

afterEach(() => {
  storage.close();
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// ─────────────────────────── input validation ───────────────────────────

describe('runVisualCheck — input validation', () => {
  it('throws classify_missing_deps when classify=true without skill+llm', async () => {
    await expect(
      runVisualCheck({
        cwd: tmpDir,
        workflowId,
        baseUrl: 'http://localhost:0',
        baselines: [makeBaselineRow()],
        viewports: VIEWPORTS,
        storage,
        auditLogger,
        classify: true,
        // visualDiffSkill + llm intentionally omitted
      }),
    ).rejects.toMatchObject({
      name: 'SnapshotCheckError',
      code: 'qaira.visual_check.classify_missing_deps',
    });
  });

  it('throws unknown_viewport when a baseline references a viewport not in the list', async () => {
    const baseline = makeBaselineRow({ viewport: 'tablet' });
    await expect(
      runVisualCheck({
        cwd: tmpDir,
        workflowId,
        baseUrl: 'http://localhost:0',
        baselines: [baseline],
        viewports: VIEWPORTS, // only "desktop"
        storage,
        auditLogger,
        classify: false,
        command: ['node', stubScript],
      }),
    ).rejects.toMatchObject({
      name: 'SnapshotCheckError',
      code: 'qaira.visual_check.unknown_viewport',
    });
  });

  it('SnapshotCheckError carries code, message, and optional cause', () => {
    const cause = new Error('underlying');
    const err = new SnapshotCheckError('qaira.visual_check.subprocess_error', 'screenshot failed', {
      cause,
    });
    expect(err.code).toBe('qaira.visual_check.subprocess_error');
    expect(err.message).toBe('screenshot failed');
    expect(err.cause).toBe(cause);
    expect(err.name).toBe('SnapshotCheckError');
  });
});

// ─────────────────────── per-baseline outcome matrix ────────────────────

describe('runVisualCheck — per-baseline outcomes', () => {
  it('missing baseline file on disk → outcome=pending_review (no throw)', async () => {
    const baseline = makeBaselineRow({
      imagePath: '.qaira/baselines/desktop/does-not-exist.png',
    });
    const result = await runVisualCheck({
      cwd: tmpDir,
      workflowId,
      baseUrl: 'http://localhost:0',
      baselines: [baseline],
      viewports: VIEWPORTS,
      storage,
      auditLogger,
      classify: false,
      command: ['node', stubScript],
    });
    expect(result.summary.total).toBe(1);
    expect(result.summary.pendingReview).toBe(1);
    expect(result.perBaseline[0]?.outcome).toBe('pending_review');
    expect(result.perBaseline[0]?.diff).toBeNull();
    expect(result.perBaseline[0]?.currentImagePath).toBeNull();
  });

  it('identical SHA → outcome=no_diff (bypasses pixelmatch)', async () => {
    // Pre-create a baseline PNG by running the stub once with the
    // expected env, then point a baseline row at it. Re-checking will
    // produce a byte-identical PNG → SHA equality short-circuit.
    const baselineFile = path.join(tmpDir, '.qaira', 'baselines', 'desktop', 'home.png');
    mkdirSync(path.dirname(baselineFile), { recursive: true });
    // Reuse the same stub to write the baseline file once.
    const { spawnSync } = await import('node:child_process');
    const r = spawnSync(process.execPath, [stubScript], {
      env: {
        ...process.env,
        QAIRA_SCREENSHOT_URL: 'http://localhost:0/',
        QAIRA_SCREENSHOT_OUTPUT: baselineFile,
        QAIRA_SCREENSHOT_VIEWPORT_W: '60',
        QAIRA_SCREENSHOT_VIEWPORT_H: '40',
      },
    });
    expect(r.status).toBe(0);

    const baseline = makeBaselineRow({
      imagePath: path.relative(tmpDir, baselineFile).split(path.sep).join('/'),
    });
    baselineRepo.create(baseline);

    const result = await runVisualCheck({
      cwd: tmpDir,
      workflowId,
      baseUrl: 'http://localhost:0',
      baselines: [baseline],
      viewports: VIEWPORTS,
      storage,
      auditLogger,
      classify: false,
      command: ['node', stubScript],
    });
    expect(result.summary.noDiff).toBe(1);
    expect(result.perBaseline[0]?.outcome).toBe('no_diff');
    // SHA-equality fast path should leave diff=null.
    expect(result.perBaseline[0]?.diff).toBeNull();
  });

  it('size mismatch (resized page) → pending_review, never no_diff', async () => {
    // Baseline captured at a DIFFERENT size (50×40) than the viewport the
    // current capture uses (60×40). The overlapping region is identical,
    // so percentageChanged ≈ 0 — but a dimension change is a real visual
    // difference and must not be swallowed as no_diff.
    const baselineFile = path.join(tmpDir, '.qaira', 'baselines', 'desktop', 'home.png');
    mkdirSync(path.dirname(baselineFile), { recursive: true });
    const { spawnSync } = await import('node:child_process');
    spawnSync(process.execPath, [stubScript], {
      env: {
        ...process.env,
        QAIRA_SCREENSHOT_URL: 'http://localhost:0/',
        QAIRA_SCREENSHOT_OUTPUT: baselineFile,
        QAIRA_SCREENSHOT_VIEWPORT_W: '50', // narrower than the 60px viewport
        QAIRA_SCREENSHOT_VIEWPORT_H: '40',
      },
    });

    const baseline = makeBaselineRow({
      imagePath: path.relative(tmpDir, baselineFile).split(path.sep).join('/'),
    });
    baselineRepo.create(baseline);

    const result = await runVisualCheck({
      cwd: tmpDir,
      workflowId,
      baseUrl: 'http://localhost:0',
      baselines: [baseline],
      viewports: VIEWPORTS, // captures current at 60×40
      storage,
      auditLogger,
      classify: false, // even with --no-classify the mismatch must surface
      command: ['node', stubScript],
    });

    expect(result.perBaseline[0]?.outcome).toBe('pending_review');
    expect(result.perBaseline[0]?.diff?.sizeMismatch).toBe(true);
    expect(result.summary.pendingReview).toBe(1);
    expect(result.summary.noDiff).toBe(0);
    // A visual_diffs row is still recorded for review.
    expect(result.perBaseline[0]?.visualDiffId).not.toBeNull();
  });

  it('drift with --no-classify → outcome=regression + visual_diffs row + audit', async () => {
    // Capture baseline as solid white.
    const baselineFile = path.join(tmpDir, '.qaira', 'baselines', 'desktop', 'home.png');
    mkdirSync(path.dirname(baselineFile), { recursive: true });
    const { spawnSync } = await import('node:child_process');
    spawnSync(process.execPath, [stubScript], {
      env: {
        ...process.env,
        QAIRA_SCREENSHOT_URL: 'http://localhost:0/',
        QAIRA_SCREENSHOT_OUTPUT: baselineFile,
        QAIRA_SCREENSHOT_VIEWPORT_W: '60',
        QAIRA_SCREENSHOT_VIEWPORT_H: '40',
      },
    });

    const baseline = makeBaselineRow({
      imagePath: path.relative(tmpDir, baselineFile).split(path.sep).join('/'),
    });
    baselineRepo.create(baseline);

    // Force the next capture (in-test) to paint a band → drift.
    process.env['QAIRA_STUB_REAL_BAND'] = '1';
    try {
      const result = await runVisualCheck({
        cwd: tmpDir,
        workflowId,
        baseUrl: 'http://localhost:0',
        baselines: [baseline],
        viewports: VIEWPORTS,
        storage,
        auditLogger,
        classify: false,
        command: ['node', stubScript],
      });
      expect(result.summary.regressions).toBe(1);
      expect(result.perBaseline[0]?.outcome).toBe('regression');
      expect(result.perBaseline[0]?.diff).not.toBeNull();
      expect(result.perBaseline[0]?.visualDiffId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);

      // visual_diffs row inserted with status=pending.
      const diffRow = storage.db
        .prepare('SELECT status FROM visual_diffs WHERE id = ?')
        .get(result.perBaseline[0]?.visualDiffId) as { status: string };
      expect(diffRow?.status).toBe('pending');

      // artifact.created audit emitted with outcome=regression.
      const auditRow = storage.db
        .prepare(
          "SELECT payload_json FROM audit_log WHERE workflow_id = ? AND event = 'artifact.created' ORDER BY id DESC LIMIT 1",
        )
        .get(workflowId) as { payload_json: string };
      const payload = JSON.parse(auditRow.payload_json) as Record<string, unknown>;
      expect(payload['kind']).toBe('visual_diff');
      expect(payload['outcome']).toBe('regression');
    } finally {
      delete process.env['QAIRA_STUB_REAL_BAND'];
    }
  });

  // Drive a drift, then classify it — covers the verdict switch
  // (regression/intentional/noise/ambiguous) + the classifier-throws path
  // that the no-classify tests above skip.
  describe('classified drift outcomes', () => {
    async function driftAndClassify(opts: {
      verdict?: string;
      throwClassifier?: boolean;
      withImages?: boolean;
      /** The skill's adjusted confidence (its confidenceFn result). */
      confidence?: number;
    }): Promise<Awaited<ReturnType<typeof runVisualCheck>>> {
      const baselineFile = path.join(tmpDir, '.qaira', 'baselines', 'desktop', 'home.png');
      mkdirSync(path.dirname(baselineFile), { recursive: true });
      const { spawnSync } = await import('node:child_process');
      spawnSync(process.execPath, [stubScript], {
        env: {
          ...process.env,
          QAIRA_SCREENSHOT_URL: 'http://localhost:0/',
          QAIRA_SCREENSHOT_OUTPUT: baselineFile,
          QAIRA_SCREENSHOT_VIEWPORT_W: '60',
          QAIRA_SCREENSHOT_VIEWPORT_H: '40',
        },
      });
      const baseline = makeBaselineRow({
        imagePath: path.relative(tmpDir, baselineFile).split(path.sep).join('/'),
      });
      baselineRepo.create(baseline);

      const llm = new MockLlmClient();
      if (opts.throwClassifier !== true && opts.verdict !== undefined) {
        enqueueVerdict(llm, opts.verdict);
      }
      // throwClassifier: enqueue nothing → skillRunner.run rejects.

      process.env['QAIRA_STUB_REAL_BAND'] = '1';
      try {
        return await runVisualCheck({
          cwd: tmpDir,
          workflowId,
          baseUrl: 'http://localhost:0',
          baselines: [baseline],
          viewports: VIEWPORTS,
          storage,
          auditLogger,
          classify: true,
          visualDiffSkill: stubVisualDiffSkill({
            withImages: opts.withImages === true,
            ...(opts.confidence !== undefined ? { confidence: opts.confidence } : {}),
          }),
          llm,
          command: ['node', stubScript],
          // Keep tests hermetic — don't shell out to git.
          recentChanges: { commitMessages: [], changedFiles: [] },
        });
      } finally {
        delete process.env['QAIRA_STUB_REAL_BAND'];
      }
    }

    it('verdict=regression → outcome=regression', async () => {
      const r = await driftAndClassify({ verdict: 'regression' });
      expect(r.perBaseline[0]?.outcome).toBe('regression');
      expect(r.summary.regressions).toBe(1);
    });

    it('verdict=intentional WITHOUT images attached → downgraded to pending_review (no silent auto-clear)', async () => {
      // The model never saw the pixels, so an "intentional" verdict must not
      // auto-clear the baseline.
      const r = await driftAndClassify({ verdict: 'intentional' });
      expect(r.perBaseline[0]?.outcome).toBe('pending_review');
      expect(r.summary.pendingReview).toBe(1);
      expect(r.summary.intentional).toBe(0);
    });

    it('verdict=intentional WITH images attached → outcome=intentional (trusted)', async () => {
      const r = await driftAndClassify({ verdict: 'intentional', withImages: true });
      expect(r.perBaseline[0]?.outcome).toBe('intentional');
      expect(r.summary.intentional).toBe(1);
    });

    it('gives the skill absolute image paths so it can load the pixels', async () => {
      seenImageInputs.length = 0;
      await driftAndClassify({ verdict: 'regression', withImages: true });
      const input = seenImageInputs[0]!;
      for (const key of ['baselineImage', 'currentImage', 'diffImage']) {
        expect(path.isAbsolute(input[key] as string), key).toBe(true);
      }
    });

    it('verdict=noise with screenshots and high confidence → noise, resolved in the database', async () => {
      const r = await driftAndClassify({ verdict: 'noise', withImages: true });
      expect(r.perBaseline[0]?.outcome).toBe('noise');
      expect(r.summary.noise).toBe(1);
      const row = storage.db
        .prepare('SELECT status, resolved_at FROM visual_diffs WHERE id = ?')
        .get(r.perBaseline[0]!.visualDiffId) as { status: string; resolved_at: string | null };
      expect(row.status).toBe('auto_resolved');
      expect(row.resolved_at).not.toBeNull();
    });

    // Live test H6: a real 1.65% heading change came back "noise" with the
    // skill's adjusted confidence at 0.20, and `snapshot check` exited 0.
    it('verdict=noise at low adjusted confidence → pending_review', async () => {
      const r = await driftAndClassify({ verdict: 'noise', withImages: true, confidence: 0.2 });
      expect(r.perBaseline[0]?.outcome).toBe('pending_review');
      expect(r.summary.noise).toBe(0);
      expect(r.summary.pendingReview).toBe(1);
    });

    it('verdict=noise WITHOUT images attached → pending_review', async () => {
      const r = await driftAndClassify({ verdict: 'noise' });
      expect(r.perBaseline[0]?.outcome).toBe('pending_review');
    });

    it('verdict=intentional at low adjusted confidence → pending_review', async () => {
      const r = await driftAndClassify({
        verdict: 'intentional',
        withImages: true,
        confidence: 0.5,
      });
      expect(r.perBaseline[0]?.outcome).toBe('pending_review');
      expect(r.summary.intentional).toBe(0);
    });

    it('verdict=ambiguous → outcome=ambiguous (pending review)', async () => {
      const r = await driftAndClassify({ verdict: 'ambiguous' });
      expect(r.perBaseline[0]?.outcome).toBe('ambiguous');
      expect(r.summary.pendingReview).toBe(1);
    });

    it('classifier failure → falls back to pending_review (does not throw)', async () => {
      const r = await driftAndClassify({ throwClassifier: true });
      expect(r.perBaseline[0]?.outcome).toBe('pending_review');
      expect(r.summary.pendingReview).toBe(1);
    });
  });

  it('subprocess failure → throws qaira.visual_check.subprocess_error', async () => {
    const baselineFile = path.join(tmpDir, '.qaira', 'baselines', 'desktop', 'home.png');
    mkdirSync(path.dirname(baselineFile), { recursive: true });
    writeFileSync(baselineFile, Buffer.from([0x89, 0x50, 0x4e, 0x47])); // PNG sig — file exists
    const baseline = makeBaselineRow({
      imagePath: path.relative(tmpDir, baselineFile).split(path.sep).join('/'),
    });

    // Point at a non-existent script so spawn rejects.
    const bogusScript = path.join(tmpDir, 'does-not-exist.mjs');
    await expect(
      runVisualCheck({
        cwd: tmpDir,
        workflowId,
        baseUrl: 'http://localhost:0',
        baselines: [baseline],
        viewports: VIEWPORTS,
        storage,
        auditLogger,
        classify: false,
        command: ['node', bogusScript],
        timeoutMs: 5_000,
      }),
    ).rejects.toMatchObject({
      name: 'SnapshotCheckError',
      code: 'qaira.visual_check.subprocess_error',
    });
  });

  it('aggregate summary tallies correctly across mixed outcomes', async () => {
    // Two baselines: one missing-on-disk (pending_review) + one
    // identical (no_diff).
    const presentFile = path.join(tmpDir, '.qaira', 'baselines', 'desktop', 'present.png');
    mkdirSync(path.dirname(presentFile), { recursive: true });
    const { spawnSync } = await import('node:child_process');
    spawnSync(process.execPath, [stubScript], {
      env: {
        ...process.env,
        QAIRA_SCREENSHOT_URL: 'http://localhost:0/',
        QAIRA_SCREENSHOT_OUTPUT: presentFile,
        QAIRA_SCREENSHOT_VIEWPORT_W: '60',
        QAIRA_SCREENSHOT_VIEWPORT_H: '40',
      },
    });

    const baselines = [
      makeBaselineRow({
        id: ulid(),
        name: 'missing',
        imagePath: '.qaira/baselines/desktop/does-not-exist.png',
      }),
      makeBaselineRow({
        id: ulid(),
        name: 'present',
        imagePath: path.relative(tmpDir, presentFile).split(path.sep).join('/'),
      }),
    ];
    for (const b of baselines) baselineRepo.create(b);

    const result = await runVisualCheck({
      cwd: tmpDir,
      workflowId,
      baseUrl: 'http://localhost:0',
      baselines,
      viewports: VIEWPORTS,
      storage,
      auditLogger,
      classify: false,
      command: ['node', stubScript],
    });
    expect(result.summary.total).toBe(2);
    expect(result.summary.pendingReview).toBe(1);
    expect(result.summary.noDiff).toBe(1);
    expect(result.summary.regressions).toBe(0);
  });

  it('writes the diff PNG to .qaira/diffs/<workflow>/<viewport>/<file> on regression', async () => {
    const baselineFile = path.join(tmpDir, '.qaira', 'baselines', 'desktop', 'home.png');
    mkdirSync(path.dirname(baselineFile), { recursive: true });
    const { spawnSync } = await import('node:child_process');
    spawnSync(process.execPath, [stubScript], {
      env: {
        ...process.env,
        QAIRA_SCREENSHOT_URL: 'http://localhost:0/',
        QAIRA_SCREENSHOT_OUTPUT: baselineFile,
        QAIRA_SCREENSHOT_VIEWPORT_W: '60',
        QAIRA_SCREENSHOT_VIEWPORT_H: '40',
      },
    });
    const baseline = makeBaselineRow({
      imagePath: path.relative(tmpDir, baselineFile).split(path.sep).join('/'),
    });
    baselineRepo.create(baseline);

    process.env['QAIRA_STUB_REAL_BAND'] = '1';
    try {
      const result = await runVisualCheck({
        cwd: tmpDir,
        workflowId,
        baseUrl: 'http://localhost:0',
        baselines: [baseline],
        viewports: VIEWPORTS,
        storage,
        auditLogger,
        classify: false,
        command: ['node', stubScript],
      });
      const diffPath = result.perBaseline[0]?.diffImagePath;
      expect(diffPath).toMatch(/\.qaira\/diffs\/.+\/desktop\/home\.png$/);
      // File on disk under cwd matches what the result reports.
      const diffAbs = path.join(tmpDir, diffPath!);
      const buf = readFileSync(diffAbs);
      // PNG magic.
      expect(buf.subarray(0, 4).toString('hex')).toBe('89504e47');
    } finally {
      delete process.env['QAIRA_STUB_REAL_BAND'];
    }
  });
});
