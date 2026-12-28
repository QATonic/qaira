import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  AuditLogger,
  cleanupCommittedBaselineUpdates,
  decideReview,
  executeBaselineUpdate,
  openReview,
  Storage,
  VisualBaselinesRepository,
  VisualDiffsRepository,
  visualProposal,
  visualSummary,
  writeBaselineManifest,
  type BaselineUpdateFaultPoint,
  type ReviewSigning,
} from '@qaira/runtime';
import type { ReviewRecord, VisualBaseline, VisualDiff } from '@qaira/shared';
import { ExitCode } from '../exit-codes.js';
import { reviewSigner } from '../manifest-seal.js';
import type { PendingItem, ReviewAction } from '../ui/SnapshotReview.js';

export interface SnapshotReviewOptions {
  cwd?: string;
  /** Restrict to one workflow's pending diffs (matches `qaira snapshot check --workflow=<id>`). */
  workflowId?: string;
  /** When true, run the review without the TUI (CI / non-interactive). */
  nonInteractive?: boolean;
  /**
   * In non-interactive mode, auto-apply each diff's classifier
   * suggestedAction when its confidence ≥ `autoApplyThreshold`
   * (default 0.85). Without this, --non-interactive errors (no TTY).
   */
  autoApply?: boolean;
  /** Confidence floor for --auto-apply. Default 0.85. */
  autoApplyThreshold?: number;
  /** Test injection — replaces the Ink render loop. */
  decideForTests?: (item: PendingItem) => ReviewAction;
  storage?: Storage;
  json?: boolean;
  quiet?: boolean;
  /** Test-only crash injection for the baseline update journal. */
  baselineUpdateFaultInjector?: (point: BaselineUpdateFaultPoint) => void;
  /** Test-only revision override; production resolves the current Git HEAD best-effort. */
  sourceRevision?: string | null;
}

export interface SnapshotReviewResult {
  exitCode: ExitCode;
  decisions: Array<{ visualDiffId: string; action: ReviewAction }>;
  /** True when at least one approve was applied (baseline file copied + row updated). */
  approvedAny: boolean;
  error?: { code: string; message: string };
}

/**
 * Apply a single review decision to the DB + filesystem. Approval
 * copies `current → baseline` and bumps the baseline's `approved_at`;
 * rejection / skip just resolve (or leave) the row's status. Per
 * QAIRA_CLICommands.md §5 idempotency rules:
 *
 *   - approve: status="approved", current PNG → baseline path,
 *     visual_baselines.approved_at refreshed.
 *   - reject:  status="rejected" (defect filing handled by W8-T3
 *     defect.create when wired up; v0.1 just records the rejection).
 *   - skip:    status stays "pending" → the diff resurfaces next run.
 */
/**
 * Map a diff's classifier verdict to a non-interactive review action,
 * gated by a confidence threshold. Returns 'skip' (leave pending) when the
 * classifier is uncertain, asks for human review, or is below threshold —
 * so auto-apply never resolves something a human should look at.
 *
 *   auto_update_baseline / ignore_as_noise (≥ threshold) → approve
 *   file_defect                            (≥ threshold) → reject
 *   human_review / ambiguous / below-threshold / unclassified → skip
 */
export function autoDecide(item: PendingItem, threshold: number): ReviewAction {
  const c = item.diff.classification;
  if (c === null || c.confidence < threshold) return 'skip';
  switch (c.suggestedAction) {
    case 'auto_update_baseline':
    case 'ignore_as_noise':
      return 'approve';
    case 'file_defect':
      return 'reject';
    case 'human_review':
    default:
      return 'skip';
  }
}

export function applyReviewDecision(args: {
  cwd: string;
  storage: Storage;
  baselineRepo: VisualBaselinesRepository;
  diffRepo: VisualDiffsRepository;
  auditLogger: AuditLogger;
  workflowId: string;
  diff: VisualDiff;
  baseline: VisualBaseline;
  action: ReviewAction;
  actor?: 'human' | 'system';
  reason?: string;
  sourceRevision?: string | null;
  faultInjector?: (point: BaselineUpdateFaultPoint) => void;
}): {
  applied: boolean;
  reason?: string;
  recovered?: boolean;
  idempotencyKey?: string;
} {
  const now = new Date().toISOString();
  if (args.action === 'approve') {
    const currentAbs = path.isAbsolute(args.diff.currentImagePath)
      ? args.diff.currentImagePath
      : path.join(args.cwd, args.diff.currentImagePath);
    if (!existsSync(currentAbs)) {
      return {
        applied: false,
        reason: `current image not found at ${currentAbs} — cannot copy to baseline.`,
      };
    }
    const baselineAbs = path.isAbsolute(args.baseline.imagePath)
      ? args.baseline.imagePath
      : path.join(args.cwd, args.baseline.imagePath);
    const actor = args.actor ?? 'human';
    const update = executeBaselineUpdate({
      projectRoot: args.cwd,
      workflowId: args.workflowId,
      baselineId: args.baseline.id,
      sourceId: args.diff.id,
      sourceImagePath: currentAbs,
      targetImagePath: baselineAbs,
      actor,
      reason: args.reason ?? 'visual-diff-approved',
      storage: args.storage,
      auditLogger: args.auditLogger,
      event: 'artifact.updated',
      eventPayload: {
        baselineId: args.baseline.id,
        diffId: args.diff.id,
        action: 'approve',
        name: args.baseline.name,
        viewport: args.baseline.viewport,
      },
      commitDatabase: (prepared) => {
        args.baselineRepo.updateImage(args.baseline.id, {
          imagePath: args.baseline.imagePath,
          approvedAt: prepared.preparedAt,
          approvedBy: prepared.actor,
        });
        args.diffRepo.resolve(args.diff.id, 'approved', prepared.preparedAt);
      },
      ...(args.sourceRevision !== undefined ? { sourceRevision: args.sourceRevision } : {}),
      ...(args.faultInjector !== undefined ? { faultInjector: args.faultInjector } : {}),
    });
    writeBaselineManifest({ projectRoot: args.cwd, storage: args.storage });
    return {
      applied: true,
      recovered: update.recovered,
      idempotencyKey: update.idempotencyKey,
    };
  }
  if (args.action === 'reject') {
    args.storage.db.transaction(() => {
      args.diffRepo.resolve(args.diff.id, 'rejected', now);
      args.auditLogger.append({
        workflowId: args.workflowId,
        phase: 'EXECUTION',
        skillId: null,
        event: 'gate.rejected',
        payload: {
          kind: 'visual_diff',
          diffId: args.diff.id,
          baselineId: args.baseline.id,
          name: args.baseline.name,
          viewport: args.baseline.viewport,
        },
        actor: 'human',
      });
    })();
    return { applied: true };
  }
  // skip: leave status pending; emit no audit (audit-log noise hurts more than it helps).
  return { applied: true };
}

/** Open (or reuse) the review record for a pending visual diff (v0.6). */
export function openVisualReview(
  cwd: string,
  storage: Storage,
  diff: VisualDiff,
  baseline: VisualBaseline,
): ReviewRecord {
  return openReview({
    storage,
    workflowId: diff.workflowId,
    kind: 'visual',
    subjectId: diff.id,
    summary: visualSummary(diff, baseline),
    proposal: visualProposal(cwd, diff, baseline),
  });
}

/**
 * Decide a visual diff through its review record (v0.6): refused when the
 * images changed since the record was opened (the reviewer saw other pixels),
 * otherwise applied and then recorded against that exact proposal, signed
 * when evidence signing is on. Skips leave both pending.
 */
export function decideVisualReview(
  args: Parameters<typeof applyReviewDecision>[0] & {
    record: ReviewRecord;
    signing?: ReviewSigning;
  },
): ReturnType<typeof applyReviewDecision> & { changed?: boolean } {
  if (args.action === 'skip') return applyReviewDecision(args);
  const current = openVisualReview(args.cwd, args.storage, args.diff, args.baseline);
  if (current.id !== args.record.id) {
    return {
      applied: false,
      changed: true,
      reason: 'the images changed since this diff was listed — review it again',
    };
  }
  const result = applyReviewDecision(args);
  if (!result.applied || current.status !== 'pending') return result;
  const actor = args.actor ?? 'human';
  decideReview({
    storage: args.storage,
    auditLogger: args.auditLogger,
    recordId: current.id,
    decision: args.action === 'approve' ? 'approved' : 'rejected',
    decidedBy: actor === 'system' ? 'system:auto-apply' : 'human',
    actor,
    reason: args.reason ?? null,
    ...(args.signing !== undefined ? { signing: args.signing } : {}),
  });
  return result;
}

/**
 * Walk the pending visual_diffs (filtered by workflow if requested),
 * load the matching baselines, run the Ink TUI, and apply each
 * decision. Tests pass `decideForTests` to short-circuit the TUI
 * with a deterministic decision-per-item callback.
 */
export async function runSnapshotReview(
  opts: SnapshotReviewOptions,
): Promise<SnapshotReviewResult> {
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const qairaDir = path.join(cwd, '.qaira');
  if (!existsSync(qairaDir) && opts.storage === undefined) {
    return {
      exitCode: ExitCode.USER_ERROR,
      decisions: [],
      approvedAny: false,
      error: {
        code: 'qaira.snapshot_review.not_initialized',
        message: `${cwd} is not a Qaira project — run \`qaira init\` first.`,
      },
    };
  }
  const ownsStorage = opts.storage === undefined;
  const storage =
    opts.storage ?? Storage.open(path.join(qairaDir, 'workflows.db'), { skipMigrations: false });
  const auditLogger = new AuditLogger(storage.db);
  const baselineRepo = new VisualBaselinesRepository(storage.db);
  const diffRepo = new VisualDiffsRepository(storage.db);

  try {
    cleanupCommittedBaselineUpdates(cwd, auditLogger);
    // An unknown --workflow is a typo, not "nothing pending" (OpenAI live run).
    if (
      opts.workflowId !== undefined &&
      storage.db.prepare('SELECT 1 FROM workflows WHERE id = ?').get(opts.workflowId) === undefined
    ) {
      return {
        exitCode: ExitCode.USER_ERROR,
        decisions: [],
        approvedAny: false,
        error: {
          code: 'qaira.snapshot_review.workflow_not_found',
          message: `No workflow with id "${opts.workflowId}". See \`qaira history\` for ids.`,
        },
      };
    }
    const pending = diffRepo.listPending(opts.workflowId);
    if (pending.length === 0) {
      if (opts.quiet !== true) {
        process.stdout.write('No pending visual diffs.\n');
      }
      return { exitCode: ExitCode.SUCCESS, decisions: [], approvedAny: false };
    }
    const items: PendingItem[] = [];
    for (const diff of pending) {
      const baseline = baselineRepo.findById(diff.baselineId);
      if (!baseline) {
        // Orphan diff (baseline deleted between check + review). Mark
        // it rejected so it doesn't loop forever, and continue.
        diffRepo.resolve(diff.id, 'rejected');
        continue;
      }
      items.push({ diff, baseline });
    }
    // Each diff's review record is bound to the images as listed now.
    const records = new Map(
      items.map((item) => [item.diff.id, openVisualReview(cwd, storage, item.diff, item.baseline)]),
    );
    const signing = reviewSigner(cwd);
    if (items.length === 0) {
      if (opts.quiet !== true) {
        process.stdout.write('No reviewable visual diffs (orphans cleaned up).\n');
      }
      return { exitCode: ExitCode.SUCCESS, decisions: [], approvedAny: false };
    }

    // Wire decision application onto each callback.
    const decisions: Array<{ visualDiffId: string; action: ReviewAction }> = [];
    let approvedAny = false;
    const onDecide = (
      item: PendingItem,
      action: ReviewAction,
      actor: 'human' | 'system' = 'human',
      reason: string = 'visual-review:human',
    ): void => {
      const result = decideVisualReview({
        record: records.get(item.diff.id)!,
        ...(signing !== undefined ? { signing } : {}),
        cwd,
        storage,
        baselineRepo,
        diffRepo,
        auditLogger,
        workflowId: item.diff.workflowId,
        diff: item.diff,
        baseline: item.baseline,
        action,
        actor,
        reason,
        ...(opts.sourceRevision !== undefined ? { sourceRevision: opts.sourceRevision } : {}),
        ...(opts.baselineUpdateFaultInjector !== undefined
          ? { faultInjector: opts.baselineUpdateFaultInjector }
          : {}),
      });
      decisions.push({ visualDiffId: item.diff.id, action });
      if (action === 'approve' && result.applied) approvedAny = true;
      if (opts.quiet !== true) {
        process.stdout.write(
          `${action === 'approve' ? '✓' : action === 'reject' ? '✗' : '○'} ${item.baseline.name}@${item.baseline.viewport}: ${action}${
            result.applied ? '' : ` (skipped: ${result.reason ?? 'unknown'})`
          }\n`,
        );
      }
    };

    if (opts.decideForTests !== undefined) {
      // Test path: apply the deterministic decision per item, no TUI.
      for (const item of items) {
        onDecide(item, opts.decideForTests(item));
      }
      return { exitCode: ExitCode.SUCCESS, decisions, approvedAny };
    }

    // `--auto-apply` is itself non-interactive; without it, the Ink review
    // needs a terminal (OpenAI live run: it crashed in raw mode and exited 0).
    const interactive = opts.nonInteractive !== true && opts.autoApply !== true;
    if (interactive && process.stdin.isTTY !== true) {
      return {
        exitCode: ExitCode.USER_ERROR,
        decisions: [],
        approvedAny: false,
        error: {
          code: 'qaira.snapshot_review.requires_tty',
          message:
            'qaira snapshot review needs an interactive terminal — pass --auto-apply ' +
            '(applies high-confidence classifier suggestions) or run it in a terminal.',
        },
      };
    }
    if (!interactive) {
      if (opts.autoApply === true) {
        // CI path: apply each diff's classifier suggestion above the
        // confidence threshold; everything uncertain stays pending.
        const threshold = opts.autoApplyThreshold ?? 0.85;
        let skipped = 0;
        for (const item of items) {
          const action = autoDecide(item, threshold);
          if (action === 'skip') {
            skipped++;
            continue;
          }
          onDecide(
            item,
            action,
            'system',
            `visual-classifier:${item.diff.classification?.suggestedAction ?? 'unknown'}`,
          );
        }
        if (opts.json !== true && opts.quiet !== true) {
          process.stdout.write(
            `Auto-applied ${decisions.length} decision(s); ${skipped} left pending for human review.\n`,
          );
        }
        // Items left pending → exit 2 (review still needed), else success.
        return {
          exitCode: skipped > 0 ? ExitCode.GATE_BLOCKED : ExitCode.SUCCESS,
          decisions,
          approvedAny,
        };
      }
      return {
        exitCode: ExitCode.USER_ERROR,
        decisions: [],
        approvedAny: false,
        error: {
          code: 'qaira.snapshot_review.requires_tty',
          message:
            'qaira snapshot review needs an interactive terminal — pass --auto-apply ' +
            '(applies high-confidence classifier suggestions) or run without --non-interactive.',
        },
      };
    }

    // Production path: render the Ink TUI and wait for it to finish.
    // Imported lazily so the test path doesn't have to load Ink at all.
    const [React, { render }, { SnapshotReview }] = await Promise.all([
      import('react'),
      import('ink'),
      import('../ui/SnapshotReview.js'),
    ]);
    await new Promise<void>((resolve) => {
      // Use createElement — calling the component as a plain function runs its
      // Ink hooks (useApp/useInput) before any render context exists, which
      // crashes with "Cannot read properties of null (reading 'useContext')".
      const instance = render(
        React.createElement(SnapshotReview, {
          items,
          onDecide,
          onExit: () => {
            instance.unmount();
            resolve();
          },
        }),
      );
      instance.waitUntilExit().then(
        () => resolve(),
        () => resolve(),
      );
    });

    return { exitCode: ExitCode.SUCCESS, decisions, approvedAny };
  } finally {
    if (ownsStorage) storage.close();
  }
}
