import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  AuditLogger,
  captureVisualBaselines,
  importBaselinesFromManifest,
  PlaywrightSubprocessAdapter,
  runVisualCheck,
  Storage,
  VisualBaselinesRepository,
  type CaptureVisualBaselinesResult,
  type LlmClientLike,
  type PerBaselineResult,
  type RunVisualCheckResult,
} from '@qaira/runtime';
import { VisualSnapshot, ulid } from '@qaira/shared';
import { DEFAULT_VISUAL_VIEWPORTS, visualDiffSkill } from '@qaira/skills';
import { ExitCode } from '../exit-codes.js';
import { loadCommandConfig, type ConfigSelection } from '../config-loader.js';
import {
  API_KEY_REJECTED,
  capFromConfig,
  llmKeyCheck,
  resolveLlmClient,
  warnAiSkipped,
} from '../llm.js';
import { starterSpec } from '../snapshot-spec.js';

void PlaywrightSubprocessAdapter;

const GLYPH = {
  ok: '✓',
  failed: '✗',
  warn: '⚠',
  blocked: '⏸',
} as const;

// ── Capture ──────────────────────────────────────────────────────

export interface SnapshotCaptureOptions {
  cwd?: string;
  /** Path to a JSON file matching DesignVisualOutput.snapshots[] (or full output). */
  spec?: string;
  /** --feature filter (matches against snapshot.name + featureName). */
  feature?: string;
  /** --viewport filter (matches snapshot.viewports[i]). */
  viewport?: string;
  /** --update — overwrite existing baselines without prompting. */
  update?: boolean;
  json?: boolean;
  quiet?: boolean;
  /** Test injection. */
  storage?: Storage;
  command?: readonly string[];
  /** Shared layered-configuration selectors supplied by the CLI. */
  configSelection?: ConfigSelection;
}

export interface SnapshotCaptureResult {
  exitCode: ExitCode;
  workflowId?: string;
  capture?: CaptureVisualBaselinesResult;
  error?: { code: string; message: string };
}

/** Thrown by loadSnapshotSpec on a malformed spec; carries a user-facing code. */
class SnapshotSpecError extends Error {
  constructor(readonly userMessage: string) {
    super(userMessage);
  }
}

export function loadSnapshotSpec(specPath: string): {
  snapshots: VisualSnapshot[];
  featureName?: string;
} {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(specPath, 'utf-8')) as Record<string, unknown>;
  } catch (err) {
    throw new SnapshotSpecError(`could not read/parse ${specPath}: ${(err as Error).message}`);
  }
  // Accept either a full DesignVisualOutput, the inner designSpec shape, or a
  // bare `snapshots: [...]` object.
  const rawSnapshots = Array.isArray(raw['snapshots'])
    ? raw['snapshots']
    : Array.isArray((raw['designSpec'] as Record<string, unknown> | undefined)?.['snapshots'])
      ? ((raw['designSpec'] as Record<string, unknown>)['snapshots'] as unknown[])
      : [];
  // Validate every entry against the schema so a missing/mis-typed field
  // (e.g. no `route`) fails with a clear message instead of crashing later
  // with "Cannot read properties of undefined (reading 'startsWith')".
  const snapshots: VisualSnapshot[] = [];
  rawSnapshots.forEach((s, i) => {
    const parsed = VisualSnapshot.safeParse(s);
    if (!parsed.success) {
      const issues = parsed.error.issues
        .map((iss) => `${iss.path.join('.') || '(root)'}: ${iss.message}`)
        .join('; ');
      throw new SnapshotSpecError(
        `spec ${specPath}: snapshots[${i}] is invalid — ${issues}. ` +
          `Each snapshot needs: id, name, route, setupSteps[], viewports[], priority (P0–P3).`,
      );
    }
    snapshots.push(parsed.data);
  });
  return {
    snapshots,
    ...(typeof raw['featureName'] === 'string' ? { featureName: raw['featureName'] } : {}),
  };
}

export async function runSnapshotCapture(
  opts: SnapshotCaptureOptions,
): Promise<SnapshotCaptureResult> {
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const qairaDir = path.join(cwd, '.qaira');
  if (!existsSync(qairaDir) && opts.storage === undefined) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.snapshot_capture.not_initialized',
        message: `${cwd} is not a Qaira project — run \`qaira init\` first.`,
      },
    };
  }

  if (opts.spec === undefined) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.snapshot_capture.no_spec',
        message:
          'no --spec provided — pass a visual spec JSON file. Create one with `qaira snapshot init-spec`; `qaira snapshot capture --help` shows the format.',
      },
    };
  }

  const specAbs = path.isAbsolute(opts.spec) ? opts.spec : path.resolve(cwd, opts.spec);
  if (!existsSync(specAbs)) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.snapshot_capture.spec_not_found',
        message: `--spec ${opts.spec} not found at ${specAbs}`,
      },
    };
  }

  const config = loadCommandConfig(cwd, opts.configSelection);
  const baseUrl = config?.app?.baseUrl ?? '';
  if (baseUrl.length === 0) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.snapshot_capture.no_base_url',
        message:
          'app.baseUrl is not set in .qaira/config.yaml — capture cannot navigate without a URL.',
      },
    };
  }

  let allSnapshots: VisualSnapshot[];
  try {
    allSnapshots = loadSnapshotSpec(specAbs).snapshots;
  } catch (err) {
    if (err instanceof SnapshotSpecError) {
      return {
        exitCode: ExitCode.USER_ERROR,
        error: { code: 'qaira.snapshot_capture.invalid_spec', message: err.userMessage },
      };
    }
    throw err;
  }
  if (allSnapshots.length === 0) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.snapshot_capture.empty_spec',
        message: `${opts.spec} contains no snapshots.`,
      },
    };
  }

  // --feature / --viewport filtering. Match against name OR featureName
  // (since callers may pass either). --viewport also filters the
  // viewports[] array on each snapshot.
  let snapshots: VisualSnapshot[] = allSnapshots;
  if (opts.feature !== undefined) {
    const feat = opts.feature;
    snapshots = snapshots.filter((s) => s.name.includes(feat));
  }
  if (opts.viewport !== undefined) {
    const vp = opts.viewport;
    snapshots = snapshots
      .map((s) => ({ ...s, viewports: s.viewports.filter((v) => v === vp) }))
      .filter((s) => s.viewports.length > 0);
  }
  if (snapshots.length === 0) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.snapshot_capture.no_match',
        message: 'no snapshots matched the supplied --feature/--viewport filters.',
      },
    };
  }

  const ownsStorage = opts.storage === undefined;
  const storage =
    opts.storage ?? Storage.open(path.join(qairaDir, 'workflows.db'), { skipMigrations: false });
  const auditLogger = new AuditLogger(storage.db);
  const baselineRepo = new VisualBaselinesRepository(storage.db);

  // --update guard: block conflicts with existing baselines.
  if (opts.update !== true) {
    for (const s of snapshots) {
      for (const v of s.viewports) {
        const existing = baselineRepo.findByNameViewport(s.name, v);
        if (existing !== null) {
          if (ownsStorage) storage.close();
          return {
            exitCode: ExitCode.USER_ERROR,
            error: {
              code: 'qaira.snapshot.baseline_exists',
              message: `baseline already exists for ${s.name}@${v} — pass --update to overwrite.`,
            },
          };
        }
      }
    }
  }

  const workflowId = ulid();
  const now = new Date().toISOString();
  storage.db
    .prepare(
      `INSERT INTO workflows
        (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'snapshot', '{}', 'running', 'LITE', 'running', ?, ?)`,
    )
    .run(workflowId, now, now);
  auditLogger.append({
    workflowId,
    phase: 'ORCHESTRATION',
    skillId: null,
    event: 'workflow.created',
    payload: { command: 'snapshot capture', spec: opts.spec, count: snapshots.length },
    actor: 'system',
  });

  const writeOut = (line: string): void => {
    if (opts.quiet === true) return;
    if (opts.json === true) {
      process.stdout.write(JSON.stringify({ kind: 'log', line }) + '\n');
    } else {
      process.stdout.write(line + '\n');
    }
  };

  writeOut(`workflow: ${workflowId}`);
  writeOut('');
  writeOut(`Capturing ${snapshots.length} snapshot(s)...`);

  try {
    const captureOpts: Parameters<typeof captureVisualBaselines>[0] = {
      cwd,
      workflowId,
      baseUrl,
      snapshots,
      // The project's viewports, so a spec can use any configured name (defect 8).
      viewports: [...(config?.visual?.viewports ?? DEFAULT_VISUAL_VIEWPORTS)],
      storage,
      auditLogger,
      // --update replaces existing baselines in place (upsert) instead of
      // inserting duplicate (name, viewport) rows.
      update: opts.update === true,
    };
    if (opts.command !== undefined) captureOpts.command = opts.command;
    const capture = await captureVisualBaselines(captureOpts);

    for (const p of capture.perPair) {
      if (p.redirectedTo !== undefined) {
        // The baseline shows the page navigation ended on, usually a login page
        // (live test: recorded silently). Setup steps are not run by capture.
        writeOut(
          `  ${GLYPH.warn} ${p.snapshotName}@${p.viewport} → ${p.imagePath} — ${p.route} redirected to ` +
            `${p.redirectedTo}; this baseline shows that page (capture does not run setupSteps).`,
        );
      } else {
        writeOut(`  ${GLYPH.ok} ${p.snapshotName}@${p.viewport} → ${p.imagePath}`);
      }
    }
    writeOut('');
    writeOut(`Done. (${capture.baselines.length} baseline(s) recorded)`);

    storage.db
      .prepare("UPDATE workflows SET status = 'succeeded', finished_at = ? WHERE id = ?")
      .run(new Date().toISOString(), workflowId);

    return { exitCode: ExitCode.SUCCESS, workflowId, capture };
  } catch (err) {
    const reason = (err as Error).message;
    storage.db
      .prepare(
        "UPDATE workflows SET status = 'failed', blocked_reason = ?, finished_at = ? WHERE id = ?",
      )
      .run(reason, new Date().toISOString(), workflowId);
    return {
      exitCode: ExitCode.TOOL_ERROR,
      workflowId,
      error: { code: 'qaira.snapshot_capture.failed', message: reason },
    };
  } finally {
    if (ownsStorage) storage.close();
  }
}

// ── Check ────────────────────────────────────────────────────────

export interface SnapshotCheckOptions {
  cwd?: string;
  feature?: string;
  viewport?: string;
  /** Pixel diff threshold in percent (default 0.1). */
  thresholdPct?: number;
  /** Skip the LLM classification step. */
  noClassify?: boolean;
  json?: boolean;
  quiet?: boolean;
  /** Test injection. */
  storage?: Storage;
  llm?: LlmClientLike;
  command?: readonly string[];
  /** Shared layered-configuration selectors supplied by the CLI. */
  configSelection?: ConfigSelection;
}

export interface SnapshotCheckResult {
  exitCode: ExitCode;
  workflowId?: string;
  check?: RunVisualCheckResult;
  error?: { code: string; message: string };
}

/**
 * Map per-baseline outcomes to the CLI's exit code per
 * QAIRA_CLICommands.md §5:
 *
 *   0 — no diffs, or only noise
 *   7 — regressions detected
 *   2 — pending review, including changes that look intentional
 *
 * Hierarchy when multiple outcomes coexist: regressions beat
 * pending_review beats clean. Noise counts as clean (it is resolved
 * automatically). An intentional change does not: its baseline is
 * unchanged until someone accepts it, so the next check would flag it
 * again (OpenAI live run: it read "all clean" and exited 0).
 */
export function exitCodeForCheck(summary: RunVisualCheckResult['summary']): ExitCode {
  if (summary.regressions > 0) return ExitCode.TESTS_FAILED;
  if (summary.pendingReview > 0 || summary.intentional > 0) return ExitCode.GATE_BLOCKED;
  return ExitCode.SUCCESS;
}

export async function runSnapshotCheck(opts: SnapshotCheckOptions): Promise<SnapshotCheckResult> {
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const qairaDir = path.join(cwd, '.qaira');
  if (!existsSync(qairaDir) && opts.storage === undefined) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.snapshot_check.not_initialized',
        message: `${cwd} is not a Qaira project — run \`qaira init\` first.`,
      },
    };
  }

  const config = loadCommandConfig(cwd, opts.configSelection);
  const baseUrl = config?.app?.baseUrl ?? '';
  if (baseUrl.length === 0) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.snapshot_check.no_base_url',
        message: 'app.baseUrl is not set in .qaira/config.yaml.',
      },
    };
  }

  const ownsStorage = opts.storage === undefined;
  const storage =
    opts.storage ?? Storage.open(path.join(qairaDir, 'workflows.db'), { skipMigrations: false });
  const auditLogger = new AuditLogger(storage.db);
  const baselineRepo = new VisualBaselinesRepository(storage.db);
  const llm = resolveLlmClient(opts.llm, config?.llm);
  const keyCheck = llmKeyCheck(opts.llm, config?.llm);

  // A fresh clone has the committed baseline images and manifest but not the (local, gitignored)
  // database rows a check reads; restore any that are missing.
  const restored = importBaselinesFromManifest({ projectRoot: cwd, storage, auditLogger });
  if (restored.imported > 0 && opts.quiet !== true) {
    process.stdout.write(
      `Restored ${restored.imported} baseline(s) from .qaira/baselines/manifest.json.\n`,
    );
  }
  for (const skip of restored.skipped) {
    process.stderr.write(`⚠ Baseline ${skip.name} ${skip.viewport} not restored: ${skip.reason}\n`);
  }

  // Filter baselines per --feature / --viewport.
  let baselines = baselineRepo.list();
  if (opts.feature !== undefined) {
    const feat = opts.feature;
    baselines = baselines.filter((b) => b.name.includes(feat));
  }
  if (opts.viewport !== undefined) {
    const vp = opts.viewport;
    baselines = baselines.filter((b) => b.viewport === vp);
  }
  if (baselines.length === 0) {
    if (ownsStorage) storage.close();
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.snapshot_check.no_baselines',
        message:
          'no baselines to check — run `qaira snapshot capture` first or relax --feature/--viewport filters.',
      },
    };
  }

  const workflowId = ulid();
  const now = new Date().toISOString();
  storage.db
    .prepare(
      `INSERT INTO workflows
        (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'snapshot', '{}', 'running', 'LITE', 'running', ?, ?)`,
    )
    .run(workflowId, now, now);
  auditLogger.append({
    workflowId,
    phase: 'ORCHESTRATION',
    skillId: null,
    event: 'workflow.created',
    payload: { command: 'snapshot check', count: baselines.length },
    actor: 'system',
  });

  const writeOut = (line: string): void => {
    if (opts.quiet === true) return;
    if (opts.json === true) {
      process.stdout.write(JSON.stringify({ kind: 'log', line }) + '\n');
    } else {
      process.stdout.write(line + '\n');
    }
  };

  writeOut(`workflow: ${workflowId}`);
  writeOut('');
  if (!keyCheck.ok && opts.noClassify !== true && opts.quiet !== true) warnAiSkipped(keyCheck);
  writeOut(`Comparing ${baselines.length} snapshot(s) against baselines...`);

  try {
    const checkOpts: Parameters<typeof runVisualCheck>[0] = {
      cwd,
      workflowId,
      baseUrl,
      baselines,
      // The project's viewports, so a spec can use any configured name (defect 8).
      viewports: [...(config?.visual?.viewports ?? DEFAULT_VISUAL_VIEWPORTS)],
      storage,
      auditLogger,
      ...(config !== undefined && config !== null ? { costCap: capFromConfig(config) } : {}),
      thresholdPct: opts.thresholdPct ?? config?.visual?.diffThresholdPercent ?? 0.1,
      // Without a key, compare exactly like --no-classify (defect 4).
      classify: opts.noClassify !== true && keyCheck.ok,
    };
    if (checkOpts.classify) {
      checkOpts.visualDiffSkill = visualDiffSkill;
      checkOpts.llm = llm;
    }
    if (opts.command !== undefined) checkOpts.command = opts.command;
    const check = await runVisualCheck(checkOpts);

    for (const p of check.perBaseline) {
      writeOut(formatPerBaseline(p));
    }
    writeOut('');
    if (check.summary.regressions > 0) {
      writeOut(
        `${GLYPH.failed} ${check.summary.regressions} regression(s) detected. Review pending: qaira snapshot review --workflow=${workflowId}`,
      );
    } else if (check.summary.pendingReview > 0 || check.summary.intentional > 0) {
      const parts = [
        ...(check.summary.pendingReview > 0
          ? [`${check.summary.pendingReview} pending review`]
          : []),
        ...(check.summary.intentional > 0
          ? [`${check.summary.intentional} change(s) look intentional — accept or reject them`]
          : []),
      ];
      writeOut(
        `${GLYPH.blocked} ${parts.join('; ')}. qaira snapshot review --workflow=${workflowId}`,
      );
    } else {
      writeOut(`${GLYPH.ok} all ${check.summary.total} snapshot(s) clean.`);
    }

    const exitCode = exitCodeForCheck(check.summary);
    storage.db
      .prepare("UPDATE workflows SET status = 'succeeded', finished_at = ? WHERE id = ?")
      .run(new Date().toISOString(), workflowId);
    return { exitCode, workflowId, check };
  } catch (err) {
    const reason = (err as Error).message;
    storage.db
      .prepare(
        "UPDATE workflows SET status = 'failed', blocked_reason = ?, finished_at = ? WHERE id = ?",
      )
      .run(reason, new Date().toISOString(), workflowId);
    // A key the provider rejected is an LLM error (exit 4), not a tool failure.
    const code = (err as { code?: unknown }).code;
    if (code === API_KEY_REJECTED) {
      return { exitCode: ExitCode.LLM_ERROR, workflowId, error: { code, message: reason } };
    }
    return {
      exitCode: ExitCode.TOOL_ERROR,
      workflowId,
      error: { code: 'qaira.snapshot_check.failed', message: reason },
    };
  } finally {
    if (ownsStorage) storage.close();
  }
}

/** First sentence (or line) of the classifier's reasoning, capped for the terminal. */
function oneLine(text: string): string {
  const first = text.trim().split(/\r?\n|(?<=[.!?])\s+/u)[0] ?? '';
  return first.length > 160 ? `${first.slice(0, 157)}…` : first;
}

/** "verdict (confidence 0.92): first sentence of the reason". */
function verdictLine(c: NonNullable<PerBaselineResult['classification']>): string {
  return `${c.verdict} (confidence ${c.confidence.toFixed(2)}): ${oneLine(c.reasoning)}`;
}

function formatPerBaseline(p: PerBaselineResult): string {
  const line = formatOutcome(p);
  return p.redirectedTo === undefined
    ? line
    : `${line}\n    ${GLYPH.warn} redirected to ${p.redirectedTo} — this compares that page, not the route (check does not run setupSteps)`;
}

function formatOutcome(p: PerBaselineResult): string {
  const label = `${p.baselineName}/${p.viewport}`.padEnd(40);
  const pct = p.diff?.percentageChanged?.toFixed(2) ?? '?';
  switch (p.outcome) {
    case 'no_diff':
      return `  ${GLYPH.ok} ${label} (no diff)`;
    case 'regression': {
      const action = p.classification?.suggestedAction ?? 'human_review';
      return [
        `  ${GLYPH.failed} ${label} (${pct}% diff)`,
        `    → ${p.classification ? verdictLine(p.classification) : 'regression: (unclassified — AI step not run)'}`,
        `    → suggested: ${action}`,
      ].join('\n');
    }
    case 'intentional': {
      const c = p.classification!;
      return [
        `  ${GLYPH.warn} ${label} (${pct}% diff)`,
        `    → ${verdictLine(c)}`,
        `    → suggested: ${c.suggestedAction}`,
      ].join('\n');
    }
    case 'noise':
      return `  ${GLYPH.ok} ${label} (noise — ${p.diff?.percentageChanged?.toFixed(2)}% sub-pixel diff)`;
    case 'ambiguous':
    case 'pending_review':
    default: {
      const c = p.classification;
      if (c === null || c === undefined) {
        const head = `  ${GLYPH.blocked} ${label} (pending review)`;
        return p.classifyError !== undefined
          ? `${head}\n    → AI classification failed: ${p.classifyError}`
          : head;
      }
      // An "intentional" / "noise" verdict lands here when it was not trusted.
      const note =
        p.untrustedReason !== undefined ? `    → not trusted: ${p.untrustedReason}` : null;
      return [
        `  ${GLYPH.blocked} ${label} (${pct}% diff, pending review)`,
        `    → ${verdictLine(c)}`,
        ...(note !== null ? [note] : []),
        `    → suggested: ${c.suggestedAction}`,
      ].join('\n');
    }
  }
}

// ── Init spec ────────────────────────────────────────────────────

export interface SnapshotInitSpecOptions {
  cwd?: string;
  /** Where to write the spec; default `visual-spec.json` in the project root. */
  path?: string;
  /** Overwrite an existing file. */
  force?: boolean;
  quiet?: boolean;
  /** Shared layered-configuration selectors supplied by the CLI. */
  configSelection?: ConfigSelection;
}

export interface SnapshotInitSpecResult {
  exitCode: ExitCode;
  /** Absolute path of the written spec. */
  path?: string;
  error?: { code: string; message: string };
}

/**
 * `qaira snapshot init-spec [path]` — write a starter visual spec (defect 8):
 * one snapshot of the home route at every viewport in `visual.viewports`.
 * Refuses to overwrite an existing file unless `force`.
 */
export async function runSnapshotInitSpec(
  opts: SnapshotInitSpecOptions,
): Promise<SnapshotInitSpecResult> {
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const target = path.resolve(cwd, opts.path ?? 'visual-spec.json');
  if (existsSync(target) && opts.force !== true) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.snapshot_init_spec.exists',
        message: `${target} already exists — pass --force to overwrite it.`,
      },
    };
  }
  const config = existsSync(path.join(cwd, '.qaira'))
    ? loadCommandConfig(cwd, opts.configSelection)
    : undefined;
  const viewports = (config?.visual?.viewports ?? DEFAULT_VISUAL_VIEWPORTS).map((v) => v.name);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(starterSpec(viewports), null, 2) + '\n');
  if (opts.quiet !== true) {
    const rel = path.relative(cwd, target) || target;
    process.stdout.write(
      `${GLYPH.ok} Wrote ${rel} (route "/", viewports: ${viewports.join(', ')}).\n` +
        `  Edit the routes, then: qaira snapshot capture --spec ${rel}\n`,
    );
  }
  return { exitCode: ExitCode.SUCCESS, path: target };
}
