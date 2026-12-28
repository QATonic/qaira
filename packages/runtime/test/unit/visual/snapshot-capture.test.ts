import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid, type VisualSnapshot } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import { Storage } from '../../../src/storage/db.js';
import {
  captureVisualBaselines,
  joinUrl,
  SnapshotCaptureError,
} from '../../../src/visual/snapshot-capture.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const stubScript = path.resolve(__dirname, '../../fixtures/visual/stub-screenshot.mjs');

let tmpDir: string;
let storage: Storage;
let auditLogger: AuditLogger;
let workflowId: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-vc-'));
  storage = Storage.open(':memory:');
  auditLogger = new AuditLogger(storage.db);
  workflowId = ulid();
  storage.db
    .prepare(
      `INSERT INTO workflows
        (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'snapshot', '{}', 'design', 'LITE', 'running', ?, ?)`,
    )
    .run(workflowId, '2026-05-04T00:00:00Z', '2026-05-04T00:00:00Z');
});

afterEach(() => {
  storage.close();
  // Windows: subprocess (stub-screenshot.mjs) sometimes still holds an
  // open handle to a file under tmpDir when this rmSync fires under
  // parallel-worker pressure. The default 5×100ms retry budget is too
  // tight when the disk is contended; bumping to 10×500ms = 5s of
  // tolerance fixes the EPERM flake observed when running under
  // `pnpm -r test`. POSIX ignores this entirely.
  try {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  } catch {
    // Last-resort: tmpdir cleanup is cosmetic in CI; OS will reap it.
    // Still preferable to fail tests for missing assertions than for
    // a tmpdir lingering 60s longer than expected.
  }
});

const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'mobile', width: 375, height: 667 },
] as const;

function makeSnapshot(over: Partial<VisualSnapshot> = {}): VisualSnapshot {
  return {
    id: over.id ?? 'V1',
    name: over.name ?? 'signup-empty',
    route: over.route ?? '/signup',
    state: over.state ?? 'initial',
    setupSteps: over.setupSteps ?? ['Navigate to /signup'],
    viewports: over.viewports ?? ['desktop', 'mobile'],
    excludeRegions: over.excludeRegions ?? [],
    priority: over.priority ?? 'P1',
    notes: over.notes,
  };
}

async function capture(over: Parameters<typeof captureVisualBaselines>[0] | object = {}) {
  const opts: Parameters<typeof captureVisualBaselines>[0] = {
    cwd: tmpDir,
    workflowId,
    baseUrl: 'https://app.example.com',
    snapshots: [makeSnapshot()],
    viewports: [...VIEWPORTS],
    storage,
    auditLogger,
    baselinesDir: path.join(tmpDir, 'baselines'),
    command: ['node', stubScript],
    ...(over as object),
  };
  return captureVisualBaselines(opts);
}

// ── Happy path ───────────────────────────────────────────────────

describe('captureVisualBaselines — happy path', () => {
  it('captures one PNG per (snapshot, viewport) pair and inserts visual_baselines rows', async () => {
    const result = await capture();
    expect(result.baselines).toHaveLength(2); // 1 snapshot × 2 viewports
    expect(result.perPair).toHaveLength(2);

    // Files on disk under baselines/<viewport>/<safe-name>.png
    for (const p of result.perPair) {
      const abs = path.join(tmpDir, 'baselines', p.viewport, 'signup-empty.png');
      expect(existsSync(abs)).toBe(true);
      // The relative imagePath stored in DB matches.
      expect(p.imagePath).toBe(
        path.posix.join('.qaira', 'baselines', p.viewport, 'signup-empty.png'),
      );
    }

    // DB rows match.
    const rows = storage.db.prepare('SELECT * FROM visual_baselines').all() as Array<
      Record<string, unknown>
    >;
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row['workflow_id']).toBe(workflowId);
      expect(row['name']).toBe('signup-empty');
      expect(['desktop', 'mobile']).toContain(row['viewport']);
    }
  });

  it('emits one artifact.created audit event per pair with the SHA-256', async () => {
    const result = await capture();
    const events = storage.db
      .prepare(
        "SELECT payload_json FROM audit_log WHERE workflow_id = ? AND event = 'artifact.created' ORDER BY id",
      )
      .all(workflowId) as Array<{ payload_json: string }>;
    expect(events).toHaveLength(2);
    for (let i = 0; i < events.length; i++) {
      const payload = JSON.parse(events[i]!.payload_json) as Record<string, unknown>;
      expect(payload['kind']).toBe('visual_baseline');
      expect(payload['sha256']).toBe(result.perPair[i]!.sha256);
      expect(typeof payload['bytes']).toBe('number');
      expect(payload['bytes']).toBeGreaterThan(0);
    }
  });

  it('persists the on-disk PNG byte-for-byte (SHA matches readFileSync)', async () => {
    const result = await capture();
    for (const p of result.perPair) {
      const abs = path.join(
        tmpDir,
        p.imagePath.replace(/^\.qaira/, 'baselines').replace('baselines/', ''),
      );
      void abs;
      const onDisk = readFileSync(path.join(tmpDir, 'baselines', p.viewport, 'signup-empty.png'));
      const sha = (await import('node:crypto')).createHash('sha256').update(onDisk).digest('hex');
      expect(sha).toBe(p.sha256);
    }
  });
});

// ── Determinism (BuildPlan W6-T2 exit criterion) ────────────────

describe('captureVisualBaselines — determinism', () => {
  it('same input → same SHA across two runs', async () => {
    const first = await capture();
    // Wipe the DB rows for round 2 so create() doesn't trip a uniq
    // constraint (id is ULID-fresh anyway, but cleaner). We keep the
    // PNG files — they'd be overwritten with identical bytes.
    storage.db.prepare('DELETE FROM visual_baselines').run();

    const second = await capture();
    expect(first.perPair.length).toBe(second.perPair.length);
    for (let i = 0; i < first.perPair.length; i++) {
      expect(second.perPair[i]!.sha256, `pair ${i} drift`).toBe(first.perPair[i]!.sha256);
    }
  });

  it('different viewports produce different SHAs (sanity)', async () => {
    const result = await capture();
    const desktop = result.perPair.find((p) => p.viewport === 'desktop')!;
    const mobile = result.perPair.find((p) => p.viewport === 'mobile')!;
    expect(desktop.sha256).not.toBe(mobile.sha256);
  });

  it('different routes produce different SHAs (sanity)', async () => {
    const result = await capture({
      snapshots: [
        makeSnapshot({ id: 'V1', name: 'a', route: '/a', viewports: ['desktop'] }),
        makeSnapshot({ id: 'V2', name: 'b', route: '/b', viewports: ['desktop'] }),
      ],
    });
    expect(result.perPair[0]!.sha256).not.toBe(result.perPair[1]!.sha256);
  });

  it('detects drift when stub injects a clock-dependent byte (negative control)', async () => {
    const original = process.env.QAIRA_STUB_SCREENSHOT_DRIFT;
    process.env.QAIRA_STUB_SCREENSHOT_DRIFT = '1';
    try {
      const first = await capture();
      // Sleep 2ms so Date.now() ticks; then re-capture.
      await new Promise((r) => setTimeout(r, 2));
      storage.db.prepare('DELETE FROM visual_baselines').run();
      const second = await capture();
      expect(second.perPair[0]!.sha256).not.toBe(first.perPair[0]!.sha256);
    } finally {
      if (original === undefined) delete process.env.QAIRA_STUB_SCREENSHOT_DRIFT;
      else process.env.QAIRA_STUB_SCREENSHOT_DRIFT = original;
    }
  });
});

describe('captureVisualBaselines — crash-safe updates', () => {
  it('resumes an interrupted --update with the exact captured bytes and one commit', async () => {
    const initial = await capture();
    const desktopPath = path.join(tmpDir, 'baselines', 'desktop', 'signup-empty.png');
    const initialBytes = readFileSync(desktopPath);

    await expect(
      capture({
        update: true,
        baseUrl: 'https://changed.example.com',
        baselineUpdateFaultInjector: (point: string) => {
          if (point === 'after_apply') throw new Error('crash-after-baseline-apply');
        },
      }),
    ).rejects.toThrow('crash-after-baseline-apply');
    const preparedBytes = readFileSync(desktopPath);
    expect(preparedBytes.equals(initialBytes)).toBe(false);

    const resumed = await capture({
      update: true,
      baseUrl: 'https://later-unrelated.example.com',
    });

    expect(readFileSync(desktopPath).equals(preparedBytes)).toBe(true);
    expect(resumed.baselines[0]?.id).toBe(initial.baselines[0]?.id);
    const updates = auditLogger
      .listEntries({ workflowId })
      .filter(
        (entry) =>
          entry.event === 'artifact.updated' &&
          (entry.payload as Record<string, unknown>)['baselineId'] === initial.baselines[0]?.id,
      );
    expect(updates).toHaveLength(1);
    expect(updates[0]?.payload).toMatchObject({
      previousImagePath: expect.stringContaining('.history'),
      action: 'update',
    });
  });
});

// ── Multi-viewport per snapshot (BuildPlan W6-T2 exit criterion) ─

describe('captureVisualBaselines — multi-viewport per snapshot', () => {
  it('captures every declared viewport per snapshot', async () => {
    const result = await capture({
      snapshots: [
        makeSnapshot({ id: 'V1', name: 'home', route: '/', viewports: ['desktop', 'mobile'] }),
        makeSnapshot({ id: 'V2', name: 'about', route: '/about', viewports: ['desktop'] }),
      ],
    });
    expect(result.baselines).toHaveLength(3); // V1×2 + V2×1
    const homeViewports = result.perPair
      .filter((p) => p.snapshotName === 'home')
      .map((p) => p.viewport);
    expect(homeViewports.sort()).toEqual(['desktop', 'mobile']);
    const aboutViewports = result.perPair
      .filter((p) => p.snapshotName === 'about')
      .map((p) => p.viewport);
    expect(aboutViewports).toEqual(['desktop']);
  });

  it('writes files under baselines/<viewport>/<safe-name>.png', async () => {
    const result = await capture({
      snapshots: [
        makeSnapshot({ id: 'V1', name: 'Signup Empty State', viewports: ['desktop', 'mobile'] }),
      ],
    });
    expect(result.baselines).toHaveLength(2);
    expect(existsSync(path.join(tmpDir, 'baselines', 'desktop', 'signup-empty-state.png'))).toBe(
      true,
    );
    expect(existsSync(path.join(tmpDir, 'baselines', 'mobile', 'signup-empty-state.png'))).toBe(
      true,
    );
  });
});

// ── Validation errors ───────────────────────────────────────────

describe('captureVisualBaselines — validation', () => {
  it('returns empty when snapshots is empty (no-op)', async () => {
    const result = await capture({ snapshots: [] });
    expect(result.baselines).toEqual([]);
    expect(result.perPair).toEqual([]);
  });

  it('throws SnapshotCaptureError on empty command', async () => {
    await expect(capture({ command: [] })).rejects.toMatchObject({
      code: 'qaira.visual_capture.invalid_command',
    });
  });

  it('throws SnapshotCaptureError when a snapshot lists no viewports', async () => {
    await expect(capture({ snapshots: [makeSnapshot({ viewports: [] })] })).rejects.toMatchObject({
      code: 'qaira.visual_capture.snapshot_no_viewports',
    });
  });

  it('throws SnapshotCaptureError on unknown viewport name', async () => {
    await expect(
      capture({ snapshots: [makeSnapshot({ viewports: ['phablet'] })] }),
    ).rejects.toMatchObject({ code: 'qaira.visual_capture.unknown_viewport' });
  });
});

// ── Subprocess error paths ──────────────────────────────────────

describe('captureVisualBaselines — subprocess errors', () => {
  it('throws subprocess_error when the stub exits nonzero', async () => {
    const original = process.env.QAIRA_STUB_SCREENSHOT_EXIT;
    process.env.QAIRA_STUB_SCREENSHOT_EXIT = '7';
    try {
      await expect(capture()).rejects.toBeInstanceOf(SnapshotCaptureError);
    } finally {
      if (original === undefined) delete process.env.QAIRA_STUB_SCREENSHOT_EXIT;
      else process.env.QAIRA_STUB_SCREENSHOT_EXIT = original;
    }
  });

  it('throws no_output when the stub exits 0 without writing the PNG', async () => {
    const original = process.env.QAIRA_STUB_SCREENSHOT_OMIT;
    process.env.QAIRA_STUB_SCREENSHOT_OMIT = '1';
    try {
      await expect(capture()).rejects.toMatchObject({
        code: 'qaira.visual_capture.no_output',
      });
    } finally {
      if (original === undefined) delete process.env.QAIRA_STUB_SCREENSHOT_OMIT;
      else process.env.QAIRA_STUB_SCREENSHOT_OMIT = original;
    }
  });

  it('throws empty_output when the stub writes a 0-byte PNG', async () => {
    const original = process.env.QAIRA_STUB_SCREENSHOT_EMPTY;
    process.env.QAIRA_STUB_SCREENSHOT_EMPTY = '1';
    try {
      await expect(capture()).rejects.toMatchObject({
        code: 'qaira.visual_capture.empty_output',
      });
    } finally {
      if (original === undefined) delete process.env.QAIRA_STUB_SCREENSHOT_EMPTY;
      else process.env.QAIRA_STUB_SCREENSHOT_EMPTY = original;
    }
  });
});

// ── joinUrl helper ──────────────────────────────────────────────

describe('joinUrl', () => {
  it.each<[string, string, string]>([
    ['https://x.test', '/foo', 'https://x.test/foo'],
    ['https://x.test/', '/foo', 'https://x.test/foo'],
    ['https://x.test', 'foo', 'https://x.test/foo'],
    ['', '/foo', '/foo'],
    ['https://x.test', 'https://other.com/abs', 'https://other.com/abs'],
  ])('joinUrl(%j, %j) === %j', (base, route, expected) => {
    expect(joinUrl(base, route)).toBe(expected);
  });
});

// Live test: a snapshot of /inventory.html recorded the login page it was
// redirected to, and capture said "✓" with no warning.
describe('captureVisualBaselines — redirects', () => {
  it('reports where navigation ended when it is not the snapshot route', async () => {
    process.env['QAIRA_STUB_FINAL_URL'] = 'http://localhost:3000/login';
    try {
      const result = await capture();
      expect(result.perPair.every((p) => p.redirectedTo === 'http://localhost:3000/login')).toBe(
        true,
      );
    } finally {
      delete process.env['QAIRA_STUB_FINAL_URL'];
    }
  });

  it('reports nothing when the page is the one requested', async () => {
    const result = await capture();
    expect(result.perPair.some((p) => p.redirectedTo !== undefined)).toBe(false);
  });
});
