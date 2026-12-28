import { spawn } from 'node:child_process';
import { resolveSpawn } from '../internal/resolve-shim.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ulid, type VisualBaseline, type VisualDiffClassification } from '@qaira/shared';
import type { AuditLogger } from '../audit/audit-logger.js';
import type { LlmClientLike } from '../llm/types.js';
import { SkillRunner } from '../skills/runner.js';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Skill = any;
import { costCapGuard, type CostCap } from '../cost/tracker.js';
import type { Storage } from '../storage/db.js';
import { VisualBaselinesRepository } from '../storage/repositories/visual-baselines.js';
import { VisualDiffsRepository } from '../storage/repositories/visual-diffs.js';
import { diffImages, type DiffImagesResult } from './diff-images.js';
import { collectRecentChanges, type RecentChanges } from './git-context.js';
import { joinUrl } from './snapshot-capture.js';
import { capturedChildEnv } from '../internal/child-env.js';
import { redirectedTo } from '../internal/redirect.js';

export class SnapshotCheckError extends Error {
  readonly code: string;
  override readonly cause?: unknown;
  constructor(code: string, message: string, opts: { cause?: unknown } = {}) {
    super(message);
    this.name = 'SnapshotCheckError';
    this.code = code;
    if (opts.cause !== undefined) this.cause = opts.cause;
  }
}

/**
 * Outcome of a single (baseline, current) comparison. The CLI's
 * snapshot-check command emits one of these per row in its
 * streaming output and rolls them up into the final exit code.
 */
export type CheckOutcome =
  | 'no_diff' // pixel diff under threshold
  | 'regression' // visual.diff verdict = regression OR --no-classify and >threshold
  | 'intentional' // visual.diff verdict = intentional
  | 'noise' // visual.diff verdict = noise
  | 'ambiguous' // visual.diff verdict = ambiguous
  | 'pending_review'; // catch-all when classification is skipped/inconclusive

export interface PerBaselineResult {
  baselineId: string;
  baselineName: string;
  viewport: string;
  outcome: CheckOutcome;
  /** Diff stats from W6-T3 (null when the baseline file was missing). */
  diff: DiffImagesResult | null;
  /** Path to the captured "current" PNG (relative to cwd, posix). */
  currentImagePath: string | null;
  /** Path to the diff PNG (relative to cwd, posix). */
  diffImagePath: string | null;
  /** classify.visual output when a diff was classified (null otherwise). */
  classification: VisualDiffClassification | null;
  /** Persisted visual_diffs row id when one was inserted. */
  visualDiffId: string | null;
  /** Why an "intentional" / "noise" verdict was not accepted (sent to review). */
  untrustedReason?: string;
  /** The classifier's error when it failed (the diff is left for review). */
  classifyError?: string;
  /** Where navigation ended when it was not the baseline's route (a login redirect). */
  redirectedTo?: string;
}

/**
 * Least adjusted visual.diff confidence (the skill's confidenceFn, which already
 * collapses a "noise" verdict on a diff above the noise bound) for an
 * "intentional" or "noise" verdict to pass a check without review. Live test
 * H6: a real change labelled "noise" at 0.20 passed with exit 0.
 */
export const VISUAL_ACCEPT_CONFIDENCE = 0.6;

export interface RunVisualCheckOptions {
  cwd: string;
  workflowId: string;
  baseUrl: string;
  /**
   * Pre-filtered baselines to check. CLI applies any --feature /
   * --viewport filtering before passing them in.
   */
  baselines: readonly VisualBaseline[];
  /** Viewport dimensions, keyed by name. Same shape as W6-T2. */
  viewports: ReadonlyArray<{ name: string; width: number; height: number }>;
  storage: Storage;
  auditLogger: AuditLogger;
  /** The workflow's cost cap, enforced before every classifier call (V6-05). */
  costCap?: CostCap;
  /**
   * Threshold (percentage of pixels) below which a diff is treated
   * as no_diff and skipped. Default 0.1% per CLI Commands §5.
   */
  thresholdPct?: number;
  /**
   * When true, runs the visual.diff classifier skill on each
   * over-threshold diff. Default true. Set false for offline runs
   * or when the LLM is unavailable.
   */
  classify?: boolean;
  /**
   * The visual.diff skill instance, plus an LLM client and a
   * SkillRunner. Required when `classify` is true.
   */
  visualDiffSkill?: Skill;
  llm?: LlmClientLike;
  skillRunner?: SkillRunner;
  /** Override the screenshot subprocess command (tests inject stub). */
  command?: readonly string[];
  /** Override the runs directory (defaults to <cwd>/.qaira/runs/<workflowId>). */
  runsDir?: string;
  /** Override the diffs directory (defaults to <cwd>/.qaira/diffs/<workflowId>). */
  diffsDir?: string;
  /** Per-pair subprocess timeout (ms). Default 60s. */
  timeoutMs?: number;
  /**
   * Recent git context fed to the classifier (commit subjects + changed
   * files). When omitted, collected from `cwd` via git (best-effort).
   * Tests inject a fixed value to avoid shelling out.
   */
  recentChanges?: RecentChanges;
  /** Cancel signal — propagated to in-flight subprocesses. */
  cancelSignal?: AbortSignal;
  /**
   * Least adjusted classifier confidence at which an "intentional" or "noise"
   * verdict is accepted without review (default VISUAL_ACCEPT_CONFIDENCE).
   * Below it the diff waits for `qaira snapshot review`.
   */
  acceptConfidence?: number;
}

export interface RunVisualCheckResult {
  perBaseline: PerBaselineResult[];
  /** Aggregate counts; the CLI maps these to exit codes. */
  summary: {
    total: number;
    noDiff: number;
    regressions: number;
    intentional: number;
    noise: number;
    pendingReview: number;
  };
}

function defaultCaptureScriptPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, 'visual', 'scripts', 'capture-screenshot.mjs'),
    path.resolve(here, 'scripts', 'capture-screenshot.mjs'),
    path.resolve(here, '..', 'visual', 'scripts', 'capture-screenshot.mjs'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return candidates[0]!;
}

function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function spawnCapture(
  bin: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  opts: { timeoutMs: number; cancelSignal?: AbortSignal },
): Promise<{ exitCode: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    // See internal/resolve-shim.ts (B1) for the cross-platform spawn
    // semantics — never shell:true.
    const r = resolveSpawn(bin, [...args]);
    const child = spawn(r.bin, [...r.args], {
      cwd,
      env,
      shell: false,
      windowsVerbatimArguments: r.windowsVerbatimArguments,
    });
    const stderrChunks: Buffer[] = [];
    let signalled = false;

    const timeout = setTimeout(() => {
      signalled = true;
      try {
        child.kill('SIGTERM');
      } catch {
        /* secondary */
      }
    }, opts.timeoutMs);
    timeout.unref?.();

    const onAbort = (): void => {
      signalled = true;
      try {
        child.kill('SIGTERM');
      } catch {
        /* same */
      }
    };
    if (opts.cancelSignal?.aborted) onAbort();
    else opts.cancelSignal?.addEventListener('abort', onAbort, { once: true });

    child.stderr.on('data', (c: Buffer) => stderrChunks.push(c));
    child.stdout.on('data', () => {
      /* discard */
    });
    child.on('error', (err) => {
      clearTimeout(timeout);
      opts.cancelSignal?.removeEventListener('abort', onAbort);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timeout);
      opts.cancelSignal?.removeEventListener('abort', onAbort);
      const stderr = Buffer.concat(stderrChunks).toString('utf-8');
      if (typeof code === 'number' && code !== 0) {
        reject(
          new Error(
            `subprocess exited ${code}${stderr.trim().length > 0 ? `: ${stderr.trim()}` : ''}`,
          ),
        );
        return;
      }
      if (signalled && code === null) {
        reject(new Error('subprocess killed (timeout or cancel)'));
        return;
      }
      resolve({ exitCode: typeof code === 'number' ? code : -1, stderr });
    });
  });
}

/**
 * Diff each baseline against a freshly-captured "current" screenshot
 * at the same route + viewport. Per CLI Commands §5 (qaira snapshot
 * check):
 *
 *   1. Re-capture screenshots at the same routes/viewports as
 *      baselines.
 *   2. Pixel-diff via pixelmatch (W6-T3's diffImages).
 *   3. For each over-threshold diff, run visual.diff (W6-T4) unless
 *      classify=false.
 *   4. Write diffs to .qaira/diffs/<workflow-id>/.
 *   5. INSERT visual_diffs rows with status='pending'.
 *
 * Exit-code mapping is the CLI's responsibility — this function
 * returns enough detail for the CLI to decide between 0/1/2.
 *
 * The check command does NOT touch visual_baselines (W6-T6's
 * `qaira snapshot review` is the only path that does so on
 * approval). This keeps capture vs check vs review responsibilities
 * disjoint.
 */
export async function runVisualCheck(opts: RunVisualCheckOptions): Promise<RunVisualCheckResult> {
  if (opts.classify === true && (opts.visualDiffSkill === undefined || opts.llm === undefined)) {
    throw new SnapshotCheckError(
      'qaira.visual_check.classify_missing_deps',
      'classify=true requires visualDiffSkill + llm to be supplied.',
    );
  }
  const command = opts.command ?? ['node', defaultCaptureScriptPath()];
  if (command.length === 0) {
    throw new SnapshotCheckError(
      'qaira.visual_check.invalid_command',
      'runVisualCheck: command must have at least one element.',
    );
  }
  const [bin, ...args] = command;
  const thresholdPct = opts.thresholdPct ?? 0.1;
  const runsDir = opts.runsDir ?? path.join(opts.cwd, '.qaira', 'runs', opts.workflowId);
  const diffsDir = opts.diffsDir ?? path.join(opts.cwd, '.qaira', 'diffs', opts.workflowId);

  const baselineRepo = new VisualBaselinesRepository(opts.storage.db);
  const diffRepo = new VisualDiffsRepository(opts.storage.db);
  const skillRunner = opts.skillRunner ?? new SkillRunner();
  const viewportByName = new Map(opts.viewports.map((v) => [v.name, v] as const));

  // Collect recent git context ONCE (it's the same for every baseline).
  // This is the classifier's primary intentional-vs-regression signal —
  // without it the diff region can't be correlated to a recent change.
  // Best-effort: empty arrays when there's no repo / git is absent.
  const recentChanges = opts.recentChanges ?? collectRecentChanges(opts.cwd);

  const perBaseline: PerBaselineResult[] = [];
  const redirects = new Map<string, string>();
  const acceptConfidence = opts.acceptConfidence ?? VISUAL_ACCEPT_CONFIDENCE;
  const summary = {
    total: 0,
    noDiff: 0,
    regressions: 0,
    intentional: 0,
    noise: 0,
    pendingReview: 0,
  };

  for (const baseline of opts.baselines) {
    summary.total++;
    const dim = viewportByName.get(baseline.viewport);
    if (!dim) {
      throw new SnapshotCheckError(
        'qaira.visual_check.unknown_viewport',
        `baseline ${baseline.id} references unknown viewport "${baseline.viewport}"`,
      );
    }
    const baselineAbsPath = path.isAbsolute(baseline.imagePath)
      ? baseline.imagePath
      : path.join(opts.cwd, baseline.imagePath);
    if (!existsSync(baselineAbsPath)) {
      perBaseline.push({
        baselineId: baseline.id,
        baselineName: baseline.name,
        viewport: baseline.viewport,
        outcome: 'pending_review',
        diff: null,
        currentImagePath: null,
        diffImagePath: null,
        classification: null,
        visualDiffId: null,
      });
      summary.pendingReview++;
      continue;
    }

    // 1. Capture current screenshot at the same viewport.
    const safe = path.basename(baseline.imagePath);
    const currentAbsPath = path.join(runsDir, baseline.viewport, safe);
    mkdirSync(path.dirname(currentAbsPath), { recursive: true });
    const env = capturedChildEnv({
      QAIRA_SCREENSHOT_URL: joinUrl(opts.baseUrl, baseline.route),
      QAIRA_SCREENSHOT_OUTPUT: currentAbsPath,
      QAIRA_SCREENSHOT_VIEWPORT_W: String(dim.width),
      QAIRA_SCREENSHOT_VIEWPORT_H: String(dim.height),
      QAIRA_SCREENSHOT_TIMEOUT_MS: String(opts.timeoutMs ?? 60_000),
    });
    try {
      await spawnCapture(bin!, args, opts.cwd, env, {
        timeoutMs: opts.timeoutMs ?? 60_000,
        ...(opts.cancelSignal !== undefined ? { cancelSignal: opts.cancelSignal } : {}),
      });
    } catch (err) {
      throw new SnapshotCheckError(
        'qaira.visual_check.subprocess_error',
        `screenshot failed for ${baseline.name}@${baseline.viewport}: ${(err as Error).message}`,
        { cause: err },
      );
    }
    if (!existsSync(currentAbsPath) || statSync(currentAbsPath).size === 0) {
      throw new SnapshotCheckError(
        'qaira.visual_check.no_output',
        `screenshot subprocess produced no output for ${baseline.name}@${baseline.viewport}`,
      );
    }
    // The screenshot script records where navigation ended; a route that
    // redirected (to a login page, say) is not the page the baseline shows
    // (OpenAI live run: it was compared silently).
    const finalUrlPath = `${currentAbsPath}.final-url`;
    const redirect = existsSync(finalUrlPath)
      ? redirectedTo(
          joinUrl(opts.baseUrl, baseline.route),
          readFileSync(finalUrlPath, 'utf-8').trim(),
        )
      : null;
    rmSync(finalUrlPath, { force: true });
    if (redirect !== null) redirects.set(baseline.id, redirect);

    // Quick SHA equality check — bypass pixelmatch when bytes match.
    const baselineBytes = readFileSync(baselineAbsPath);
    const currentBytes = readFileSync(currentAbsPath);
    const baselineSha = sha256Hex(baselineBytes);
    const currentSha = sha256Hex(currentBytes);

    const currentImagePath = path.relative(opts.cwd, currentAbsPath).split(path.sep).join('/');
    const diffAbsPath = path.join(diffsDir, baseline.viewport, safe);
    const diffImagePath = path.relative(opts.cwd, diffAbsPath).split(path.sep).join('/');

    if (baselineSha === currentSha) {
      perBaseline.push({
        baselineId: baseline.id,
        baselineName: baseline.name,
        viewport: baseline.viewport,
        outcome: 'no_diff',
        diff: null,
        currentImagePath,
        diffImagePath: null,
        classification: null,
        visualDiffId: null,
      });
      summary.noDiff++;
      continue;
    }

    // 2. Pixel-diff via pixelmatch.
    mkdirSync(path.dirname(diffAbsPath), { recursive: true });
    const diff = diffImages(baselineAbsPath, currentAbsPath, diffAbsPath);

    // A dimension change is a real visual difference even when the
    // OVERLAPPING region is pixel-identical (diffImages only compares the
    // common min(w)×min(h) area, so percentageChanged can be ~0). Never
    // let a resized page slip through as `no_diff`: force it to pending
    // review so a human sees it.
    if (diff.sizeMismatch) {
      const diffId = ulid();
      diffRepo.create({
        id: diffId,
        workflowId: opts.workflowId,
        baselineId: baseline.id,
        currentImagePath,
        diffImagePath,
        pixelsChanged: diff.pixelsChanged,
        percentageChanged: diff.percentageChanged,
        classification: null,
        status: 'pending',
        createdAt: new Date().toISOString(),
        resolvedAt: null,
      });
      opts.auditLogger.append({
        workflowId: opts.workflowId,
        phase: 'EXECUTION',
        skillId: null,
        event: 'artifact.created',
        payload: {
          kind: 'visual_diff',
          visualDiffId: diffId,
          baselineId: baseline.id,
          baselineName: baseline.name,
          viewport: baseline.viewport,
          outcome: 'size_mismatch',
        },
        actor: 'system',
      });
      perBaseline.push({
        baselineId: baseline.id,
        baselineName: baseline.name,
        viewport: baseline.viewport,
        outcome: 'pending_review',
        diff,
        currentImagePath,
        diffImagePath,
        classification: null,
        visualDiffId: diffId,
      });
      summary.pendingReview++;
      continue;
    }

    // Below threshold → still no_diff for routing purposes (matches
    // CLI Commands §5 "default 0.1%").
    if (diff.percentageChanged < thresholdPct) {
      perBaseline.push({
        baselineId: baseline.id,
        baselineName: baseline.name,
        viewport: baseline.viewport,
        outcome: 'no_diff',
        diff,
        currentImagePath,
        diffImagePath,
        classification: null,
        visualDiffId: null,
      });
      summary.noDiff++;
      continue;
    }

    // 3. Optionally classify.
    let classification: VisualDiffClassification | null = null;
    let outcome: CheckOutcome = 'pending_review';
    let untrustedReason: string | undefined;
    let classifyError: string | undefined;
    if (opts.classify === true) {
      try {
        const skillCtx = {
          workflowId: opts.workflowId,
          projectMemory: '',
          prior: {},
          auditLogger: opts.auditLogger,
          llm: opts.llm!,
          ...(opts.costCap !== undefined
            ? {
                beforeModelCall: costCapGuard({
                  db: opts.storage.db,
                  auditLogger: opts.auditLogger,
                  workflowId: opts.workflowId,
                  cap: opts.costCap,
                }),
              }
            : {}),
        };
        const skillInput = {
          snapshotName: baseline.name,
          route: baseline.route,
          ...(baseline.state !== null ? { state: baseline.state } : {}),
          // Absolute paths: the skill loads the pixels to send as images.
          baselineImage: baselineAbsPath,
          currentImage: path.resolve(opts.cwd, currentImagePath),
          diffImage: path.resolve(opts.cwd, diffImagePath),
          diffStats: {
            pixelsChanged: diff.pixelsChanged,
            totalPixels: diff.totalPixels,
            percentageChanged: diff.percentageChanged,
            changedRegions: diff.changedRegions.map((r) => ({
              x: r.minX,
              y: r.minY,
              width: r.maxX - r.minX,
              height: r.maxY - r.minY,
            })),
          },
          recentChanges,
        };
        const result = await skillRunner.run(opts.visualDiffSkill, skillCtx, skillInput);
        const cls = (result.output as { classification: VisualDiffClassification }).classification;
        classification = cls;
        // A verdict that clears a diff without review ("intentional", "noise")
        // needs the model to have seen the screenshots AND the skill's adjusted
        // confidence to clear the bar. Live test H6: a real 1.65% heading change
        // came back "noise" at adjusted confidence 0.20 and the check exited 0.
        const trusted = (result.imagesAttached ?? 0) > 0 && result.confidence >= acceptConfidence;
        switch (cls.verdict) {
          case 'regression':
            outcome = 'regression';
            summary.regressions++;
            break;
          case 'intentional':
          case 'noise':
            if (trusted) {
              outcome = cls.verdict;
              if (cls.verdict === 'intentional') summary.intentional++;
              else summary.noise++;
            } else {
              untrustedReason =
                (result.imagesAttached ?? 0) === 0
                  ? 'the model did not receive the screenshots'
                  : `confidence ${result.confidence.toFixed(2)} is below ${acceptConfidence}`;
              outcome = 'pending_review';
              summary.pendingReview++;
            }
            break;
          case 'ambiguous':
          default:
            outcome = 'ambiguous';
            summary.pendingReview++;
            break;
        }
      } catch (err) {
        // A rejected key fails every remaining classification too: stop the
        // check and say so (it used to end silently with exit 2).
        if ((err as { code?: unknown }).code === 'qaira.llm.api_key_rejected') throw err;
        // Any other classifier failure → leave classification null, treat
        // as pending_review, and report why. Don't fail the whole check on
        // a single LLM hiccup.
        classifyError = (err as Error).message ?? String(err);
        outcome = 'pending_review';
        summary.pendingReview++;
      }
    } else {
      // --no-classify: any over-threshold diff counts as a
      // regression for exit-code purposes (matches the CLI spec's
      // "non-zero exit if regressions found" intent without the
      // LLM cost).
      outcome = 'regression';
      summary.regressions++;
    }

    // 4. INSERT a visual_diffs row. Accepted noise needs no review, so it is
    // resolved at once — the row agrees with the exit code.
    const diffId = ulid();
    const createdAt = new Date().toISOString();
    const autoResolved = outcome === 'noise';
    diffRepo.create({
      id: diffId,
      workflowId: opts.workflowId,
      baselineId: baseline.id,
      currentImagePath,
      diffImagePath,
      pixelsChanged: diff.pixelsChanged,
      percentageChanged: diff.percentageChanged,
      classification,
      status: autoResolved ? 'auto_resolved' : 'pending',
      createdAt,
      resolvedAt: autoResolved ? createdAt : null,
    });

    opts.auditLogger.append({
      workflowId: opts.workflowId,
      phase: 'EXECUTION',
      skillId: null,
      event: 'artifact.created',
      payload: {
        kind: 'visual_diff',
        visualDiffId: diffId,
        baselineId: baseline.id,
        baselineName: baseline.name,
        viewport: baseline.viewport,
        pixelsChanged: diff.pixelsChanged,
        percentageChanged: diff.percentageChanged,
        outcome,
      },
      actor: 'system',
    });

    void baselineRepo;

    perBaseline.push({
      baselineId: baseline.id,
      baselineName: baseline.name,
      viewport: baseline.viewport,
      outcome,
      diff,
      currentImagePath,
      diffImagePath,
      classification,
      visualDiffId: diffId,
      ...(untrustedReason !== undefined ? { untrustedReason } : {}),
      ...(classifyError !== undefined ? { classifyError } : {}),
    });
  }

  for (const entry of perBaseline) {
    const redirect = redirects.get(entry.baselineId);
    if (redirect !== undefined) entry.redirectedTo = redirect;
  }
  return { perBaseline, summary };
}
