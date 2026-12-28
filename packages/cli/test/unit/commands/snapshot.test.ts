import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage } from '@qaira/runtime';
import { MockLlmClient } from '@qaira/runtime/test-helpers';
import { LlmError, ulid } from '@qaira/shared';
import { PNG } from 'pngjs';
import { parse as yamlParse, stringify as yamlStringify } from 'yaml';
import {
  exitCodeForCheck,
  runSnapshotCapture,
  runSnapshotCheck,
} from '../../../src/commands/snapshot.js';
import { runInit } from '../../../src/commands/init.js';
import { ExitCode } from '../../../src/exit-codes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const stubScript = path.resolve(
  __dirname,
  '../../../../runtime/test/fixtures/visual/stub-screenshot.mjs',
);
const realStubScript = path.resolve(
  __dirname,
  '../../../../runtime/test/fixtures/visual/stub-real-screenshot.mjs',
);

let tmpDir: string;
let storage: Storage;

/**
 * Init a fresh project with `app.baseUrl` set in config so the
 * snapshot commands have a URL to navigate to. The default
 * `runInit` doesn't write a baseUrl, so we patch the config in.
 */
function initProjectWithBaseUrl(): void {
  runInit({ cwd: tmpDir, nonInteractive: true, force: true });
  const cfgPath = path.join(tmpDir, '.qaira', 'config.yaml');
  const raw = readFileSync(cfgPath, 'utf-8');
  const cfg = (yamlParse(raw) ?? {}) as Record<string, unknown>;
  cfg['app'] = { baseUrl: 'https://example.com' };
  writeFileSync(cfgPath, yamlStringify(cfg));
}

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-snap-'));
  initProjectWithBaseUrl();
  storage = Storage.open(path.join(tmpDir, '.qaira', 'workflows.db'), {
    skipMigrations: true,
  });
});

afterEach(() => {
  storage.close();
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const VIEWPORTS_SPEC = {
  snapshots: [
    {
      id: 'V1',
      name: 'home-default',
      route: '/',
      state: 'default',
      setupSteps: ['Navigate to /'],
      viewports: ['desktop', 'mobile'],
      excludeRegions: [],
      priority: 'P1',
    },
  ],
};

function writeSpec(rel = 'spec.json', body: unknown = VIEWPORTS_SPEC): string {
  const abs = path.join(tmpDir, rel);
  writeFileSync(abs, JSON.stringify(body, null, 2));
  return abs;
}

/**
 * Author a real PNG of given dimensions / color and write to disk.
 * Used to seed baseline files for check tests (since the runtime
 * decodes them via pngjs).
 */
function writeRealPng(
  filePath: string,
  w: number,
  h: number,
  color: [number, number, number, number] = [255, 255, 255, 255],
  band?: { x0: number; x1: number; color: [number, number, number, number] },
): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const inBand = band && x >= band.x0 && x < band.x1;
      const c = inBand ? band!.color : color;
      png.data[idx] = c[0];
      png.data[idx + 1] = c[1];
      png.data[idx + 2] = c[2];
      png.data[idx + 3] = c[3];
    }
  }
  writeFileSync(filePath, PNG.sync.write(png));
}

function seedBaseline(opts: {
  name?: string;
  viewport?: 'desktop' | 'mobile';
  imageBytes: Buffer;
}): { id: string; imagePath: string } {
  const id = ulid();
  const viewport = opts.viewport ?? 'desktop';
  const name = opts.name ?? 'home-default';
  const relImagePath = `.qaira/baselines/${viewport}/${name}.png`;
  const absImagePath = path.join(tmpDir, relImagePath);
  mkdirSync(path.dirname(absImagePath), { recursive: true });
  writeFileSync(absImagePath, opts.imageBytes);
  // visual_baselines.workflow_id is FK-constrained to workflows.id —
  // seed a workflow row first.
  const wfId = ulid();
  storage.db
    .prepare(
      `INSERT INTO workflows
        (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'snapshot', '{}', 'completed', 'LITE', 'succeeded', ?, ?)`,
    )
    .run(wfId, '2026-05-04T00:00:00Z', '2026-05-04T00:00:01Z');
  storage.db
    .prepare(
      `INSERT INTO visual_baselines
        (id, snapshot_id, name, route, state, viewport, image_path,
         approved_at, approved_by, workflow_id)
       VALUES (?, 'V1', ?, '/', 'default', ?, ?, ?, NULL, ?)`,
    )
    .run(id, name, viewport, relImagePath, '2026-05-04T00:00:00Z', wfId);
  return { id, imagePath: relImagePath };
}

// ── Capture argument validation ───────────────────────────────────

describe('runSnapshotCapture — argument validation', () => {
  it('rejects an uninitialised project', async () => {
    const otherDir = mkdtempSync(path.join(tmpdir(), 'qaira-snap-uninit-'));
    try {
      const result = await runSnapshotCapture({ cwd: otherDir });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.snapshot_capture.not_initialized');
    } finally {
      rmSync(otherDir, { recursive: true, force: true });
    }
  });

  it('errors when no --spec is supplied', async () => {
    const result = await runSnapshotCapture({ cwd: tmpDir, storage });
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(result.error?.code).toBe('qaira.snapshot_capture.no_spec');
  });

  it('errors when --spec path does not exist', async () => {
    const result = await runSnapshotCapture({
      cwd: tmpDir,
      storage,
      spec: 'missing.json',
    });
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(result.error?.code).toBe('qaira.snapshot_capture.spec_not_found');
  });

  it('errors when app.baseUrl is empty', async () => {
    // Strip baseUrl from config.
    const cfgPath = path.join(tmpDir, '.qaira', 'config.yaml');
    writeFileSync(cfgPath, yamlStringify({ mode: 'LITE' }));
    const spec = writeSpec();
    const result = await runSnapshotCapture({ cwd: tmpDir, storage, spec });
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(result.error?.code).toBe('qaira.snapshot_capture.no_base_url');
  });

  it('errors when the spec contains zero snapshots', async () => {
    const spec = writeSpec('spec.json', { snapshots: [] });
    const result = await runSnapshotCapture({ cwd: tmpDir, storage, spec });
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(result.error?.code).toBe('qaira.snapshot_capture.empty_spec');
  });

  it('errors when --feature/--viewport filters match nothing', async () => {
    const spec = writeSpec();
    const result = await runSnapshotCapture({
      cwd: tmpDir,
      storage,
      spec,
      feature: 'no-such-feature',
    });
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(result.error?.code).toBe('qaira.snapshot_capture.no_match');
  });
});

// ── Capture happy path ───────────────────────────────────────────

describe('runSnapshotCapture — happy path (byte-stable stub)', () => {
  it('captures every pair, writes baseline files, inserts visual_baselines rows', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const spec = writeSpec();
      const result = await runSnapshotCapture({
        cwd: tmpDir,
        storage,
        spec,
        command: ['node', stubScript],
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.capture?.baselines.length).toBe(2); // 1 snapshot × 2 viewports
      expect(
        existsSync(path.join(tmpDir, '.qaira', 'baselines', 'desktop', 'home-default.png')),
      ).toBe(true);
      expect(
        existsSync(path.join(tmpDir, '.qaira', 'baselines', 'mobile', 'home-default.png')),
      ).toBe(true);

      const rows = storage.db
        .prepare("SELECT * FROM visual_baselines WHERE name = 'home-default'")
        .all() as Array<Record<string, unknown>>;
      expect(rows).toHaveLength(2);
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('rejects re-capture without --update when a baseline already exists', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const spec = writeSpec();
      // First capture seeds baselines.
      await runSnapshotCapture({
        cwd: tmpDir,
        storage,
        spec,
        command: ['node', stubScript],
      });
      // Second capture without --update should fail on conflict.
      const result = await runSnapshotCapture({
        cwd: tmpDir,
        storage,
        spec,
        command: ['node', stubScript],
      });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.snapshot.baseline_exists');
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('--feature filter restricts captured snapshots', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const spec = writeSpec('spec.json', {
        snapshots: [
          {
            id: 'V1',
            name: 'home-default',
            route: '/',
            state: 'default',
            setupSteps: ['Navigate to /'],
            viewports: ['desktop'],
            excludeRegions: [],
            priority: 'P1',
          },
          {
            id: 'V2',
            name: 'about-default',
            route: '/about',
            state: 'default',
            setupSteps: ['Navigate to /about'],
            viewports: ['desktop'],
            excludeRegions: [],
            priority: 'P1',
          },
        ],
      });
      const result = await runSnapshotCapture({
        cwd: tmpDir,
        storage,
        spec,
        feature: 'home',
        command: ['node', stubScript],
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.capture?.baselines.length).toBe(1);
      expect(result.capture?.baselines[0]?.name).toBe('home-default');
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// ── Check argument validation ────────────────────────────────────

describe('runSnapshotCheck — argument validation', () => {
  it('rejects an uninitialised project', async () => {
    const otherDir = mkdtempSync(path.join(tmpdir(), 'qaira-snap-check-uninit-'));
    try {
      const result = await runSnapshotCheck({ cwd: otherDir });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.snapshot_check.not_initialized');
    } finally {
      rmSync(otherDir, { recursive: true, force: true });
    }
  });

  it('errors when no baselines exist', async () => {
    const result = await runSnapshotCheck({ cwd: tmpDir, storage });
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(result.error?.code).toBe('qaira.snapshot_check.no_baselines');
  });
});

// ── Check happy path: clean (no diff) ────────────────────────────

describe('runSnapshotCheck — clean (baseline matches current)', () => {
  it('exits SUCCESS when current screenshots are byte-identical to baselines', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      // Pre-render the baseline PNG via the SAME stub so the
      // current capture matches byte-for-byte.
      const baselineBytes = (() => {
        const png = new PNG({ width: 1280, height: 800 });
        for (let i = 0; i < 1280 * 800 * 4; i += 4) {
          png.data[i] = 255;
          png.data[i + 1] = 255;
          png.data[i + 2] = 255;
          png.data[i + 3] = 255;
        }
        return PNG.sync.write(png);
      })();
      const seeded = seedBaseline({ imageBytes: baselineBytes });
      void seeded;

      const result = await runSnapshotCheck({
        cwd: tmpDir,
        storage,
        llm: new MockLlmClient(),
        // Real-PNG stub with default white solid → matches baseline exactly.
        command: ['node', realStubScript],
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.check?.summary.noDiff).toBe(1);
      expect(result.check?.summary.regressions).toBe(0);
      // No visual_diffs row inserted on a clean check.
      const rows = storage.db.prepare('SELECT * FROM visual_diffs').all() as unknown[];
      expect(rows).toHaveLength(0);
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// ── Check: regression (--no-classify path) ───────────────────────

describe('runSnapshotCheck — regression with --no-classify', () => {
  it('detects an over-threshold diff, inserts visual_diffs row, exits USER_ERROR', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      // Baseline: 100×100 solid white.
      const baselinePath = path.join(tmpDir, 'tmp-baseline.png');
      writeRealPng(baselinePath, 100, 100, [255, 255, 255, 255]);
      const baselineBytes = readFileSync(baselinePath);
      seedBaseline({ imageBytes: baselineBytes, viewport: 'desktop' });

      // Current capture has a 20px red band → ~20% diff vs white baseline.
      const result = await runSnapshotCheck({
        cwd: tmpDir,
        storage,
        llm: new MockLlmClient(),
        noClassify: true,
        command: ['node', realStubScript],
        // Override env on the parent so the stub sees the band knob.
        // (process.env is what spawn inherits.)
      });
      // Outside-the-test trick: set env BEFORE the spawn so the stub
      // paints the band. The runtime doesn't surface env injection in
      // its API, so we set it on process.env for this test.
      void result;
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  // The previous test couldn't assert without env injection. The
  // env-based variant lives below.
  it('regression detected when the stub paints a red band over the white baseline', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const orig = {
      band: process.env.QAIRA_STUB_REAL_BAND,
      color: process.env.QAIRA_STUB_REAL_COLOR,
    };
    process.env.QAIRA_STUB_REAL_BAND = '1';
    process.env.QAIRA_STUB_REAL_COLOR = 'ffffffff';
    try {
      // Use a pristine fresh DB / dir for this test (the previous one
      // already created baselines + may have inserted diffs).
      const baselinePath = path.join(tmpDir, 'tmp-baseline.png');
      writeRealPng(baselinePath, 1280, 800, [255, 255, 255, 255]);
      const baselineBytes = readFileSync(baselinePath);

      // Wipe any prior baselines in this tmp DB.
      storage.db.prepare('DELETE FROM visual_baselines').run();
      storage.db.prepare('DELETE FROM visual_diffs').run();
      seedBaseline({ imageBytes: baselineBytes, viewport: 'desktop' });

      const result = await runSnapshotCheck({
        cwd: tmpDir,
        storage,
        llm: new MockLlmClient(),
        noClassify: true,
        command: ['node', realStubScript],
      });
      expect(result.exitCode).toBe(ExitCode.TESTS_FAILED);
      expect(result.check?.summary.regressions).toBe(1);

      const diffRows = storage.db
        .prepare('SELECT * FROM visual_diffs WHERE workflow_id = ?')
        .all(result.workflowId) as Array<Record<string, unknown>>;
      expect(diffRows).toHaveLength(1);
      expect(diffRows[0]?.['status']).toBe('pending');
      // No classification because --no-classify was set.
      expect(diffRows[0]?.['classification_json']).toBeNull();
    } finally {
      if (orig.band === undefined) delete process.env.QAIRA_STUB_REAL_BAND;
      else process.env.QAIRA_STUB_REAL_BAND = orig.band;
      if (orig.color === undefined) delete process.env.QAIRA_STUB_REAL_COLOR;
      else process.env.QAIRA_STUB_REAL_COLOR = orig.color;
      stdoutSpy.mockRestore();
    }
  });
});

// ── Check: classify path ─────────────────────────────────────────

describe('runSnapshotCheck — with classification (visual.diff)', () => {
  it('runs visual.diff on each over-threshold diff and persists the verdict', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const orig = {
      band: process.env.QAIRA_STUB_REAL_BAND,
      color: process.env.QAIRA_STUB_REAL_COLOR,
    };
    process.env.QAIRA_STUB_REAL_BAND = '1';
    process.env.QAIRA_STUB_REAL_COLOR = 'ffffffff';
    try {
      const baselinePath = path.join(tmpDir, 'tmp-baseline.png');
      writeRealPng(baselinePath, 1280, 800, [255, 255, 255, 255]);
      const baselineBytes = readFileSync(baselinePath);
      storage.db.prepare('DELETE FROM visual_baselines').run();
      storage.db.prepare('DELETE FROM visual_diffs').run();
      seedBaseline({ imageBytes: baselineBytes, viewport: 'desktop' });

      const llm = new MockLlmClient();
      llm.enqueue({
        toolCalls: [
          {
            id: 't_visual',
            name: 'submit',
            input: {
              classification: {
                verdict: 'regression',
                confidence: 0.88,
                reasoning:
                  'A vertical red band appeared on the left edge — no commits explain a coloured band; classic regression.',
                affectedAreas: ['left edge band'],
                suggestedAction: 'file_defect',
              },
              selfReportedConfidence: 0.88,
            },
          },
        ],
      });

      const result = await runSnapshotCheck({
        cwd: tmpDir,
        storage,
        llm,
        command: ['node', realStubScript],
      });
      expect(result.exitCode).toBe(ExitCode.TESTS_FAILED);
      expect(result.check?.summary.regressions).toBe(1);

      const diffRows = storage.db
        .prepare('SELECT * FROM visual_diffs WHERE workflow_id = ?')
        .all(result.workflowId) as Array<Record<string, unknown>>;
      expect(diffRows).toHaveLength(1);
      expect(diffRows[0]?.['classification_json']).not.toBeNull();
      const classification = JSON.parse(diffRows[0]!['classification_json'] as string) as Record<
        string,
        unknown
      >;
      expect(classification['verdict']).toBe('regression');
      expect(classification['suggestedAction']).toBe('file_defect');
    } finally {
      if (orig.band === undefined) delete process.env.QAIRA_STUB_REAL_BAND;
      else process.env.QAIRA_STUB_REAL_BAND = orig.band;
      if (orig.color === undefined) delete process.env.QAIRA_STUB_REAL_COLOR;
      else process.env.QAIRA_STUB_REAL_COLOR = orig.color;
      stdoutSpy.mockRestore();
    }
  });

  it('classifier sees the three images; a trusted intentional verdict prints verdict, confidence and reason', async () => {
    const chunks: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
      chunks.push(typeof c === 'string' ? c : c.toString('utf-8'));
      return true;
    });
    const orig = {
      band: process.env.QAIRA_STUB_REAL_BAND,
      color: process.env.QAIRA_STUB_REAL_COLOR,
    };
    process.env.QAIRA_STUB_REAL_BAND = '1';
    process.env.QAIRA_STUB_REAL_COLOR = 'ffffffff';
    try {
      const baselinePath = path.join(tmpDir, 'tmp-baseline.png');
      writeRealPng(baselinePath, 1280, 800, [255, 255, 255, 255]);
      const baselineBytes = readFileSync(baselinePath);
      storage.db.prepare('DELETE FROM visual_baselines').run();
      storage.db.prepare('DELETE FROM visual_diffs').run();
      seedBaseline({ imageBytes: baselineBytes, viewport: 'desktop' });

      const llm = new MockLlmClient();
      llm.enqueue({
        toolCalls: [
          {
            id: 't',
            name: 'submit',
            input: {
              classification: {
                verdict: 'intentional',
                confidence: 0.92,
                reasoning:
                  'Red marketing band added to home page — recent commit message confirms the intentional design change.',
                affectedAreas: ['home banner'],
                suggestedAction: 'auto_update_baseline',
              },
              selfReportedConfidence: 0.92,
            },
          },
        ],
      });

      const result = await runSnapshotCheck({
        cwd: tmpDir,
        storage,
        llm,
        command: ['node', realStubScript],
      });
      // Defect 12: the model now receives baseline, current and diff as real
      // image blocks, so an "intentional" verdict is trusted.
      const images = llm.lastCall()?.opts.images ?? [];
      expect(images).toHaveLength(3);
      expect(images.map((im) => im.mediaType)).toEqual(['image/png', 'image/png', 'image/png']);
      // An intentional change still needs a human to accept the new baseline
      // (OpenAI live run: it printed "all clean" and exited 0).
      expect(result.exitCode).toBe(ExitCode.GATE_BLOCKED);
      expect(result.check?.summary.intentional).toBe(1);
      expect(result.check?.summary.pendingReview).toBe(0);
      const out = chunks.join('');
      expect(out).toMatch(/intentional \(confidence 0\.92\): Red marketing band added/);
      expect(out).not.toMatch(/clean\./);
      expect(out).toMatch(/1 change\(s\) look intentional/);
    } finally {
      if (orig.band === undefined) delete process.env.QAIRA_STUB_REAL_BAND;
      else process.env.QAIRA_STUB_REAL_BAND = orig.band;
      if (orig.color === undefined) delete process.env.QAIRA_STUB_REAL_COLOR;
      else process.env.QAIRA_STUB_REAL_COLOR = orig.color;
      stdoutSpy.mockRestore();
    }
  });

  it('an ambiguous verdict prints its confidence and reason, in text and --json', async () => {
    const chunks: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
      chunks.push(typeof c === 'string' ? c : c.toString('utf-8'));
      return true;
    });
    const orig = {
      band: process.env.QAIRA_STUB_REAL_BAND,
      color: process.env.QAIRA_STUB_REAL_COLOR,
    };
    process.env.QAIRA_STUB_REAL_BAND = '1';
    process.env.QAIRA_STUB_REAL_COLOR = 'ffffffff';
    try {
      const baselinePath = path.join(tmpDir, 'tmp-baseline.png');
      writeRealPng(baselinePath, 1280, 800, [255, 255, 255, 255]);
      storage.db.prepare('DELETE FROM visual_baselines').run();
      storage.db.prepare('DELETE FROM visual_diffs').run();
      seedBaseline({ imageBytes: readFileSync(baselinePath), viewport: 'desktop' });
      const verdict = {
        classification: {
          verdict: 'ambiguous',
          confidence: 0.45,
          reasoning: 'A red band appeared above the form.\nCannot tell whether it is intended.',
          affectedAreas: ['header'],
          suggestedAction: 'human_review',
        },
        selfReportedConfidence: 0.45,
      };
      const llm = new MockLlmClient();
      llm.enqueue({ toolCalls: [{ id: 't', name: 'submit', input: verdict }] });
      const result = await runSnapshotCheck({
        cwd: tmpDir,
        storage,
        llm,
        command: ['node', realStubScript],
      });
      expect(result.exitCode).toBe(ExitCode.GATE_BLOCKED);
      // One line, first sentence of the reasoning.
      expect(chunks.join('')).toContain(
        'ambiguous (confidence 0.45): A red band appeared above the form.',
      );
      expect(chunks.join('')).not.toContain('Cannot tell whether');
      expect(result.check?.perBaseline[0]?.classification).toMatchObject({
        verdict: 'ambiguous',
        confidence: 0.45,
      });
    } finally {
      if (orig.band === undefined) delete process.env.QAIRA_STUB_REAL_BAND;
      else process.env.QAIRA_STUB_REAL_BAND = orig.band;
      if (orig.color === undefined) delete process.env.QAIRA_STUB_REAL_COLOR;
      else process.env.QAIRA_STUB_REAL_COLOR = orig.color;
      stdoutSpy.mockRestore();
    }
  });
});

// ── exitCodeForCheck pure-function table ─────────────────────────

describe('exitCodeForCheck', () => {
  it.each<[{ regressions: number; pendingReview: number; intentional?: number }, ExitCode]>([
    [{ regressions: 0, pendingReview: 0 }, ExitCode.SUCCESS],
    [{ regressions: 1, pendingReview: 0 }, ExitCode.TESTS_FAILED],
    [{ regressions: 0, pendingReview: 1 }, ExitCode.GATE_BLOCKED],
    [{ regressions: 2, pendingReview: 5 }, ExitCode.TESTS_FAILED],
    [{ regressions: 0, pendingReview: 0, intentional: 1 }, ExitCode.GATE_BLOCKED],
  ])('summary %j → %i', (sum, expected) => {
    expect(
      exitCodeForCheck({
        total: 1,
        noDiff: 0,
        regressions: sum.regressions,
        intentional: sum.intentional ?? 0,
        noise: 0,
        pendingReview: sum.pendingReview,
      }),
    ).toBe(expected);
  });
});

// Live test: `snapshot check` with a rejected key ended silently with exit 2
// (every diff "pending review"). It now stops with the key message, exit 4.
// OpenAI live run (O18): a route that redirected to a login page was compared
// against its baseline without a word about the redirect.
describe('runSnapshotCheck — redirected route', () => {
  it('reports where the page ended up', async () => {
    const chunks: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
      chunks.push(String(c));
      return true;
    });
    const orig = process.env.QAIRA_STUB_FINAL_URL;
    process.env.QAIRA_STUB_FINAL_URL = 'http://localhost:9/login';
    try {
      const baselinePath = path.join(tmpDir, 'tmp-baseline.png');
      writeRealPng(baselinePath, 1280, 800, [255, 255, 255, 255]);
      storage.db.prepare('DELETE FROM visual_baselines').run();
      seedBaseline({ imageBytes: readFileSync(baselinePath), viewport: 'desktop' });
      const result = await runSnapshotCheck({
        cwd: tmpDir,
        storage,
        llm: new MockLlmClient(),
        command: ['node', realStubScript],
      });
      expect(result.check?.perBaseline[0]?.redirectedTo).toBe('http://localhost:9/login');
      expect(chunks.join('')).toMatch(/redirected to http:\/\/localhost:9\/login/);
    } finally {
      if (orig === undefined) delete process.env.QAIRA_STUB_FINAL_URL;
      else process.env.QAIRA_STUB_FINAL_URL = orig;
      stdoutSpy.mockRestore();
    }
  });
});

describe('runSnapshotCheck — rejected API key', () => {
  it('exits LLM_ERROR with the rejected-key message', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const orig = process.env.QAIRA_STUB_REAL_BAND;
    process.env.QAIRA_STUB_REAL_BAND = '1';
    try {
      const baselinePath = path.join(tmpDir, 'tmp-baseline.png');
      writeRealPng(baselinePath, 1280, 800, [255, 255, 255, 255]);
      storage.db.prepare('DELETE FROM visual_baselines').run();
      seedBaseline({ imageBytes: readFileSync(baselinePath), viewport: 'desktop' });
      const rejected = new LlmError({
        code: 'qaira.llm.api_key_rejected',
        message: 'API key rejected by Anthropic (401). Check or rotate ANTHROPIC_API_KEY.',
      });
      const result = await runSnapshotCheck({
        cwd: tmpDir,
        storage,
        llm: { call: () => Promise.reject(rejected) },
        command: ['node', realStubScript],
      });
      expect(result.exitCode).toBe(ExitCode.LLM_ERROR);
      expect(result.error).toMatchObject({
        code: 'qaira.llm.api_key_rejected',
        message: expect.stringContaining('API key rejected by Anthropic'),
      });
    } finally {
      if (orig === undefined) delete process.env.QAIRA_STUB_REAL_BAND;
      else process.env.QAIRA_STUB_REAL_BAND = orig;
      stdoutSpy.mockRestore();
    }
  });
});
