import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReviewRecordsRepository, Storage, VisualDiffsRepository } from '@qaira/runtime';
import { ulid } from '@qaira/shared';
import { autoDecide, runSnapshotReview } from '../../../src/commands/snapshot-review.js';
import { runInit } from '../../../src/commands/init.js';
import { runReview } from '../../../src/commands/review.js';
import type { PendingItem, ReviewAction } from '../../../src/ui/SnapshotReview.js';
import { ExitCode } from '../../../src/exit-codes.js';

let tmpDir: string;
let storage: Storage;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-rev-'));
  runInit({ cwd: tmpDir, nonInteractive: true, force: true });
  storage = Storage.open(path.join(tmpDir, '.qaira', 'workflows.db'), {
    skipMigrations: true,
  });
});

afterEach(() => {
  storage.close();
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

interface SeedOpts {
  workflowId?: string;
  baselineId?: string;
  diffId?: string;
  /** Bytes for the BASELINE PNG file written under .qaira/baselines/. */
  baselineBytes?: Buffer;
  /** Bytes for the CURRENT PNG file written under .qaira/runs/. */
  currentBytes?: Buffer;
  /** Skip writing the current file (covers "current missing" branch). */
  omitCurrent?: boolean;
  name?: string;
  viewport?: 'desktop' | 'mobile';
  classification?: unknown;
}

function seedPair(opts: SeedOpts = {}): {
  workflowId: string;
  baselineId: string;
  diffId: string;
  baselineImagePath: string;
  currentImagePath: string;
} {
  const workflowId = opts.workflowId ?? ulid();
  const baselineId = opts.baselineId ?? ulid();
  const diffId = opts.diffId ?? ulid();
  const name = opts.name ?? 'home-default';
  const viewport = opts.viewport ?? 'desktop';
  const baselineRel = `.qaira/baselines/${viewport}/${name}.png`;
  const currentRel = `.qaira/runs/${workflowId}/${viewport}/${name}.png`;
  const baselineAbs = path.join(tmpDir, baselineRel);
  const currentAbs = path.join(tmpDir, currentRel);
  mkdirSync(path.dirname(baselineAbs), { recursive: true });
  writeFileSync(baselineAbs, opts.baselineBytes ?? Buffer.from('PNG-BASELINE-BYTES'));
  if (opts.omitCurrent !== true) {
    mkdirSync(path.dirname(currentAbs), { recursive: true });
    writeFileSync(currentAbs, opts.currentBytes ?? Buffer.from('PNG-CURRENT-BYTES'));
  }

  storage.db
    .prepare(
      `INSERT INTO workflows
        (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'snapshot', '{}', 'completed', 'LITE', 'succeeded', ?, ?)`,
    )
    .run(workflowId, '2026-05-04T00:00:00Z', '2026-05-04T00:00:01Z');
  storage.db
    .prepare(
      `INSERT INTO visual_baselines
        (id, snapshot_id, name, route, state, viewport, image_path,
         approved_at, approved_by, workflow_id)
       VALUES (?, 'V1', ?, '/', 'default', ?, ?, ?, NULL, ?)`,
    )
    .run(baselineId, name, viewport, baselineRel, '2026-05-04T00:00:00Z', workflowId);
  storage.db
    .prepare(
      `INSERT INTO visual_diffs
        (id, workflow_id, baseline_id, current_image_path, diff_image_path,
         pixels_changed, percentage_changed, classification_json, status,
         created_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, 1024, 1.5, ?, 'pending', ?, NULL)`,
    )
    .run(
      diffId,
      workflowId,
      baselineId,
      currentRel,
      `.qaira/diffs/${workflowId}/${viewport}/${name}.png`,
      opts.classification === undefined ? null : JSON.stringify(opts.classification),
      '2026-05-04T00:00:00Z',
    );
  return {
    workflowId,
    baselineId,
    diffId,
    baselineImagePath: baselineRel,
    currentImagePath: currentRel,
  };
}

// ── Argument validation ──────────────────────────────────────────

describe('runSnapshotReview — argument validation', () => {
  it('rejects an uninitialised project', async () => {
    const otherDir = mkdtempSync(path.join(tmpdir(), 'qaira-rev-uninit-'));
    try {
      const result = await runSnapshotReview({ cwd: otherDir });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.snapshot_review.not_initialized');
    } finally {
      rmSync(otherDir, { recursive: true, force: true });
    }
  });

  it('reports SUCCESS with "no pending" message when there are zero pending diffs', async () => {
    const writes: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
      writes.push(typeof c === 'string' ? c : c.toString('utf-8'));
      return true;
    });
    try {
      const result = await runSnapshotReview({ cwd: tmpDir, storage });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.decisions).toEqual([]);
      expect(writes.join('')).toContain('No pending visual diffs');
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('errors when --non-interactive is set without decideForTests', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      seedPair();
      const result = await runSnapshotReview({
        cwd: tmpDir,
        storage,
        nonInteractive: true,
      });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.snapshot_review.requires_tty');
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// OpenAI live run (Q4): `--auto-apply` without `--non-interactive` opened the
// Ink TUI, which crashed without a TTY ("Raw mode is not supported") and exited 0.
describe('runSnapshotReview — no terminal', () => {
  function withoutTty<T>(fn: () => Promise<T>): Promise<T> {
    const desc = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    return fn().finally(() => {
      if (desc !== undefined) Object.defineProperty(process.stdin, 'isTTY', desc);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    });
  }

  it('--auto-apply runs the non-interactive policy on its own', async () => {
    const writes: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
      writes.push(String(c));
      return true;
    });
    try {
      seedPair();
      const result = await withoutTty(() =>
        runSnapshotReview({ cwd: tmpDir, storage, autoApply: true }),
      );
      // The unclassified diff stays pending → review still needed.
      expect(result.exitCode).toBe(ExitCode.GATE_BLOCKED);
      expect(writes.join('')).toContain('left pending for human review');
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('refuses the interactive review without a terminal instead of crashing', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      seedPair();
      const result = await withoutTty(() => runSnapshotReview({ cwd: tmpDir, storage }));
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.snapshot_review.requires_tty');
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// ── Approve: copies current → baseline + audits artifact.updated ──

describe('runSnapshotReview — approve action', () => {
  it('copies current image to the baseline path and resolves the diff to approved', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const { workflowId, baselineId, diffId, baselineImagePath, currentImagePath } = seedPair({
        baselineBytes: Buffer.from('OLD-BASELINE'),
        currentBytes: Buffer.from('NEW-APPROVED-IMAGE'),
      });
      const result = await runSnapshotReview({
        cwd: tmpDir,
        storage,
        decideForTests: () => 'approve' as ReviewAction,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.approvedAny).toBe(true);
      expect(result.decisions).toEqual([{ visualDiffId: diffId, action: 'approve' }]);

      // Baseline file on disk now holds the current bytes.
      const baselineNow = readFileSync(path.join(tmpDir, baselineImagePath));
      expect(baselineNow.toString('utf-8')).toBe('NEW-APPROVED-IMAGE');

      // visual_diffs row is approved; visual_baselines.approved_at refreshed.
      const diff = storage.db
        .prepare('SELECT status, resolved_at FROM visual_diffs WHERE id = ?')
        .get(diffId) as { status: string; resolved_at: string };
      expect(diff.status).toBe('approved');
      expect(diff.resolved_at).not.toBeNull();

      const baseline = storage.db
        .prepare('SELECT approved_at, approved_by FROM visual_baselines WHERE id = ?')
        .get(baselineId) as { approved_at: string; approved_by: string };
      expect(baseline.approved_by).toBe('human');
      expect(new Date(baseline.approved_at).getTime()).toBeGreaterThan(
        new Date('2026-05-04T00:00:00Z').getTime(),
      );

      // artifact.updated audit event written.
      const audit = storage.db
        .prepare(
          "SELECT payload_json FROM audit_log WHERE workflow_id = ? AND event = 'artifact.updated'",
        )
        .get(workflowId) as { payload_json: string };
      const payload = JSON.parse(audit.payload_json) as Record<string, unknown>;
      expect(payload['kind']).toBe('visual_baseline');
      expect(payload['action']).toBe('approve');
      expect(payload['baselineId']).toBe(baselineId);
      void currentImagePath;
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('skips approval (returns "current image not found") when the current PNG is missing', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const { diffId, baselineImagePath } = seedPair({
        baselineBytes: Buffer.from('OLD-BASELINE'),
        omitCurrent: true,
      });
      const before = readFileSync(path.join(tmpDir, baselineImagePath)).toString('utf-8');
      const result = await runSnapshotReview({
        cwd: tmpDir,
        storage,
        decideForTests: () => 'approve' as ReviewAction,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      // approvedAny stays false because the file copy failed.
      expect(result.approvedAny).toBe(false);

      // Baseline file unchanged.
      const after = readFileSync(path.join(tmpDir, baselineImagePath)).toString('utf-8');
      expect(after).toBe(before);

      // diff row is STILL pending — failed approval should not resolve.
      const diff = storage.db
        .prepare('SELECT status FROM visual_diffs WHERE id = ?')
        .get(diffId) as { status: string };
      expect(diff.status).toBe('pending');
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('recovers the exact approved image after interruption between file and database commits', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const { workflowId, diffId, baselineImagePath, currentImagePath } = seedPair({
        baselineBytes: Buffer.from('OLD-BASELINE'),
        currentBytes: Buffer.from('APPROVED-AT-DECISION-TIME'),
      });
      await expect(
        runSnapshotReview({
          cwd: tmpDir,
          storage,
          decideForTests: () => 'approve',
          sourceRevision: 'b'.repeat(40),
          baselineUpdateFaultInjector: (point) => {
            if (point === 'after_apply') throw new Error('simulated-crash-after-apply');
          },
        }),
      ).rejects.toThrow('simulated-crash-after-apply');
      expect(
        storage.db.prepare('SELECT status FROM visual_diffs WHERE id = ?').get(diffId),
      ).toMatchObject({ status: 'pending' });

      writeFileSync(path.join(tmpDir, currentImagePath), 'LATER-CAPTURE-MUST-NOT-WIN');
      const recovered = await runSnapshotReview({
        cwd: tmpDir,
        storage,
        decideForTests: () => 'approve',
        sourceRevision: 'b'.repeat(40),
      });

      expect(recovered.approvedAny).toBe(true);
      expect(readFileSync(path.join(tmpDir, baselineImagePath), 'utf8')).toBe(
        'APPROVED-AT-DECISION-TIME',
      );
      const audit = storage.db
        .prepare(
          "SELECT payload_json FROM audit_log WHERE workflow_id = ? AND event = 'artifact.updated'",
        )
        .all(workflowId) as Array<{ payload_json: string }>;
      expect(audit).toHaveLength(1);
      expect(JSON.parse(audit[0]!.payload_json)).toMatchObject({
        sourceRevision: 'b'.repeat(40),
        previousImagePath: expect.stringContaining('.history'),
      });
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('cleans a committed journal after interruption without repeating the approval', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const { workflowId } = seedPair({
        baselineBytes: Buffer.from('OLD-BASELINE'),
        currentBytes: Buffer.from('APPROVED-BASELINE'),
      });
      await expect(
        runSnapshotReview({
          cwd: tmpDir,
          storage,
          decideForTests: () => 'approve',
          baselineUpdateFaultInjector: (point) => {
            if (point === 'after_commit') throw new Error('simulated-crash-after-commit');
          },
        }),
      ).rejects.toThrow('simulated-crash-after-commit');
      const recoveryDir = path.join(tmpDir, '.qaira', 'recovery', 'baseline-updates');
      expect(existsSync(recoveryDir)).toBe(true);

      const resumed = await runSnapshotReview({ cwd: tmpDir, storage });

      expect(resumed.decisions).toEqual([]);
      const committed = storage.db
        .prepare(
          "SELECT COUNT(*) AS count FROM audit_log WHERE workflow_id = ? AND event = 'artifact.updated'",
        )
        .get(workflowId) as { count: number };
      expect(committed.count).toBe(1);
      expect(
        existsSync(recoveryDir) &&
          (await import('node:fs')).readdirSync(recoveryDir).some((name) => name.endsWith('.json')),
      ).toBe(false);
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// ── Reject: marks diff rejected + emits gate.rejected audit ──────

describe('runSnapshotReview — reject action', () => {
  it('marks the diff rejected and emits gate.rejected; baseline file untouched', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const { workflowId, diffId, baselineId, baselineImagePath } = seedPair({
        baselineBytes: Buffer.from('BASELINE-PROTECTED'),
        currentBytes: Buffer.from('REJECTED-CURRENT'),
      });
      const beforeBaseline = readFileSync(path.join(tmpDir, baselineImagePath)).toString('utf-8');

      const result = await runSnapshotReview({
        cwd: tmpDir,
        storage,
        decideForTests: () => 'reject' as ReviewAction,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.approvedAny).toBe(false);
      expect(result.decisions).toEqual([{ visualDiffId: diffId, action: 'reject' }]);

      // Baseline untouched — that's the whole point of reject.
      expect(readFileSync(path.join(tmpDir, baselineImagePath)).toString('utf-8')).toBe(
        beforeBaseline,
      );

      // diff row → rejected.
      const diff = storage.db
        .prepare('SELECT status, resolved_at FROM visual_diffs WHERE id = ?')
        .get(diffId) as { status: string; resolved_at: string };
      expect(diff.status).toBe('rejected');
      expect(diff.resolved_at).not.toBeNull();

      // gate.rejected audit emitted.
      const audit = storage.db
        .prepare(
          "SELECT payload_json FROM audit_log WHERE workflow_id = ? AND event = 'gate.rejected'",
        )
        .get(workflowId) as { payload_json: string };
      const payload = JSON.parse(audit.payload_json) as Record<string, unknown>;
      expect(payload['baselineId']).toBe(baselineId);
      expect(payload['kind']).toBe('visual_diff');
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// ── Skip: leaves diff pending, no audit ──────────────────────────

describe('runSnapshotReview — skip action', () => {
  it('leaves the diff at status="pending" and emits no audit row', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const { workflowId, diffId } = seedPair();
      const result = await runSnapshotReview({
        cwd: tmpDir,
        storage,
        decideForTests: () => 'skip' as ReviewAction,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.decisions).toEqual([{ visualDiffId: diffId, action: 'skip' }]);

      const diff = storage.db
        .prepare('SELECT status FROM visual_diffs WHERE id = ?')
        .get(diffId) as { status: string };
      expect(diff.status).toBe('pending');

      // No artifact.updated / gate.rejected for skip.
      const updated = storage.db
        .prepare(
          "SELECT COUNT(*) as c FROM audit_log WHERE workflow_id = ? AND event IN ('artifact.updated', 'gate.rejected')",
        )
        .get(workflowId) as { c: number };
      expect(updated.c).toBe(0);
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// ── Mixed walk + filtering ───────────────────────────────────────

describe('runSnapshotReview — multi-item walk', () => {
  it('processes every pending diff and reports decisions in order', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const a = seedPair({ name: 'a' });
      const b = seedPair({ name: 'b', viewport: 'mobile' });
      const c = seedPair({ name: 'c' });
      const decideMap: Record<string, ReviewAction> = {
        [a.diffId]: 'approve',
        [b.diffId]: 'reject',
        [c.diffId]: 'skip',
      };
      const result = await runSnapshotReview({
        cwd: tmpDir,
        storage,
        decideForTests: (item) => decideMap[item.diff.id]!,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.decisions.map((d) => d.action).sort()).toEqual(['approve', 'reject', 'skip']);
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it("respects --workflow filter (only that workflow id's diffs are reviewed)", async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const wf1 = seedPair({ name: 'in-scope', workflowId: ulid() });
      seedPair({ name: 'out-of-scope', workflowId: ulid() });
      const result = await runSnapshotReview({
        cwd: tmpDir,
        storage,
        workflowId: wf1.workflowId,
        decideForTests: () => 'skip' as ReviewAction,
      });
      expect(result.decisions).toHaveLength(1);
      expect(result.decisions[0]?.visualDiffId).toBe(wf1.diffId);
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// ── Orphan handling ──────────────────────────────────────────────

describe('runSnapshotReview — orphan diffs', () => {
  it('auto-rejects diffs whose baseline row was deleted', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const { baselineId, diffId } = seedPair();
      // Delete the baseline row to simulate an orphan. visual_diffs has
      // a FK on baseline_id, so we briefly disable FK enforcement for
      // the surgical delete — the production orphan path triggers when
      // the baseline is missing for any reason (e.g. row deleted via a
      // future cleanup tool, or DB restored from a partial backup).
      storage.db.pragma('foreign_keys = OFF');
      storage.db.prepare('DELETE FROM visual_baselines WHERE id = ?').run(baselineId);
      storage.db.pragma('foreign_keys = ON');

      const result = await runSnapshotReview({
        cwd: tmpDir,
        storage,
        decideForTests: () => 'approve' as ReviewAction,
      });
      // No items reached the decideForTests callback (the orphan was
      // cleaned up before the loop).
      expect(result.decisions).toEqual([]);
      expect(result.exitCode).toBe(ExitCode.SUCCESS);

      const diff = storage.db
        .prepare('SELECT status FROM visual_diffs WHERE id = ?')
        .get(diffId) as { status: string };
      expect(diff.status).toBe('rejected');
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

describe('autoDecide (non-interactive --auto-apply policy)', () => {
  function item(
    over: { verdict?: string; confidence?: number; suggestedAction?: string } | null,
  ): PendingItem {
    const classification =
      over === null
        ? null
        : {
            verdict: over.verdict ?? 'intentional',
            confidence: over.confidence ?? 0.9,
            reasoning: 'r',
            affectedAreas: ['a'],
            suggestedAction: over.suggestedAction ?? 'auto_update_baseline',
          };
    return {
      diff: { classification } as PendingItem['diff'],
      baseline: {} as PendingItem['baseline'],
    };
  }

  it('approves auto_update_baseline above threshold', () => {
    expect(
      autoDecide(item({ suggestedAction: 'auto_update_baseline', confidence: 0.9 }), 0.85),
    ).toBe('approve');
  });

  it('approves ignore_as_noise above threshold', () => {
    expect(autoDecide(item({ suggestedAction: 'ignore_as_noise', confidence: 0.9 }), 0.85)).toBe(
      'approve',
    );
  });

  it('rejects file_defect above threshold', () => {
    expect(autoDecide(item({ suggestedAction: 'file_defect', confidence: 0.95 }), 0.85)).toBe(
      'reject',
    );
  });

  it('skips human_review regardless of confidence', () => {
    expect(autoDecide(item({ suggestedAction: 'human_review', confidence: 1 }), 0.85)).toBe('skip');
  });

  it('skips anything below the confidence threshold', () => {
    expect(
      autoDecide(item({ suggestedAction: 'auto_update_baseline', confidence: 0.5 }), 0.85),
    ).toBe('skip');
  });

  it('skips an unclassified diff', () => {
    expect(autoDecide(item(null), 0.85)).toBe('skip');
  });
});

// OpenAI live run (Q12): an unknown --workflow said "No pending visual diffs"
// and exited 0.
describe('runSnapshotReview — unknown workflow', () => {
  it('exits 1 for a workflow id that does not exist', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runSnapshotReview({ cwd: tmpDir, storage, workflowId: 'NOPE' });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.snapshot_review.workflow_not_found');
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// ── v0.6 unified review records ──────────────────────────────────

describe('visual decisions are review records', () => {
  it('records an approval bound to both images', async () => {
    const seeded = seedPair();
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runSnapshotReview({
        cwd: tmpDir,
        storage,
        decideForTests: () => 'approve',
      });
      expect(result.approvedAny).toBe(true);
    } finally {
      writeSpy.mockRestore();
    }
    const record = new ReviewRecordsRepository(storage.db).currentForSubject(
      'visual',
      seeded.diffId,
    )!;
    expect(record).toMatchObject({ status: 'approved', decidedBy: 'human' });
    const proposal = record.proposal as Record<string, unknown>;
    expect(proposal['currentSha256']).toBe(
      createHash('sha256').update(Buffer.from('PNG-CURRENT-BYTES')).digest('hex'),
    );
    expect(proposal['baselineSha256']).toBe(
      createHash('sha256').update(Buffer.from('PNG-BASELINE-BYTES')).digest('hex'),
    );
  });

  it('refuses the approval when the new image changed after it was listed', async () => {
    const seeded = seedPair();
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runSnapshotReview({
        cwd: tmpDir,
        storage,
        decideForTests: () => {
          // A re-run overwrites the screenshot while the reviewer looks at the old one.
          writeFileSync(path.join(tmpDir, seeded.currentImagePath), 'PNG-NEWER-BYTES');
          return 'approve';
        },
      });
      expect(result.approvedAny).toBe(false);
    } finally {
      writeSpy.mockRestore();
    }
    expect(readFileSync(path.join(tmpDir, seeded.baselineImagePath), 'utf-8')).toBe(
      'PNG-BASELINE-BYTES',
    );
    expect(new VisualDiffsRepository(storage.db).findById(seeded.diffId)?.status).toBe('pending');
    // The listed version was superseded; the new one waits for review.
    const current = new ReviewRecordsRepository(storage.db).currentForSubject(
      'visual',
      seeded.diffId,
    )!;
    expect(current.status).toBe('pending');
    expect((current.proposal as Record<string, unknown>)['currentSha256']).toBe(
      createHash('sha256').update('PNG-NEWER-BYTES').digest('hex'),
    );
  });

  it('is in the unified queue and can be decided there by diff id', async () => {
    const seeded = seedPair();
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const listed = await runReview({ cwd: tmpDir, storage, list: true });
      expect(listed.queue).toEqual([
        expect.objectContaining({ kind: 'visual', subjectId: seeded.diffId }),
      ]);
      const reviewed = await runReview({ cwd: tmpDir, storage, reject: seeded.diffId });
      expect(reviewed.decisions).toEqual([
        {
          gateId: seeded.diffId,
          action: 'reject',
          kind: 'visual',
          reviewId: listed.queue![0]!.reviewId,
        },
      ]);
    } finally {
      writeSpy.mockRestore();
    }
    expect(new VisualDiffsRepository(storage.db).findById(seeded.diffId)?.status).toBe('rejected');
  });
});
