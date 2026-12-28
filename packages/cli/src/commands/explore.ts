import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  AuditLogger,
  capturePageSnapshot as defaultCapturePageSnapshot,
  CostTracker,
  fileDefect,
  loadProjectMemory,
  type McpClient,
  PageCaptureError,
  SkillRunner,
  Storage,
  WorkflowsRepository,
  type LlmClientLike,
  costCapGuard,
} from '@qaira/runtime';
import { type ExploreCharterOutput, type Finding, type Mode, ulid } from '@qaira/shared';
import {
  defectCreateSkill,
  exploreCharterSkill,
  type DefectCreateInputType,
  type ExploreCharterInputType,
} from '@qaira/skills';
import { ExitCode } from '../exit-codes.js';
import { loadCommandConfig, type ConfigSelection } from '../config-loader.js';
import {
  API_KEY_MISSING,
  isLlmFailure,
  keyRejectedError,
  llmKeyCheck,
  resolveLlmClient,
  capFromConfig,
} from '../llm.js';

export interface ExploreCommandOptions {
  /** Project directory; defaults to cwd. */
  cwd?: string;
  /** URL to start the session at. Required. */
  url: string;
  /** Time budget in seconds. Defaults to 600 (10 min). */
  duration?: number;
  /** Optional natural-language focus hint ("checkout flow"). */
  focus?: string;
  /** When true, generate the charter and stop — no session, no findings. */
  charterOnly?: boolean;
  /**
   * When true, skip defect.create + filing for findings. Useful in
   * dry-run / preview workflows. Findings are still persisted to
   * `.qaira/specs/<workflow-id>/`. Wins over `fileHypotheses`.
   */
  noDefects?: boolean;
  /**
   * Opt in to filing unverified hypotheses as defects on the stdout target,
   * titled `[Hypothesis] …` and labelled `hypothesis` + `unverified`. Off by
   * default: no browser session runs, so nothing has been reproduced.
   */
  fileHypotheses?: boolean;
  /** Override mode (defaults to config or LITE). */
  mode?: Mode;
  json?: boolean;
  quiet?: boolean;
  /** Inject the LLM client (tests pass MockLlmClient). */
  llm?: LlmClientLike;
  /** Inject Storage (tests pass an in-memory instance). */
  storage?: Storage;
  /**
   * Capture the initial page snapshot. v0.1 reuses the
   * heal.locator-style capturePageSnapshot helper. Tests inject a stub
   * that returns synthetic HTML; production uses the bundled headless
   * Playwright capture script.
   */
  capturePageSnapshot?: (opts: {
    url: string;
    cwd: string;
  }) => Promise<{ url: string; html: string; consoleErrors?: string[]; title?: string } | null>;
  /** Legacy injection seam retained for API compatibility; unverified findings are not sent externally. */
  mcpClient?: McpClient;
  /**
   * Defect filing target. Defaults to `'stdout'` so a fresh `qaira
   * explore` works with no MCP setup. Override via the
   * --defect-target / config flow.
   */
  defectTarget?: 'stdout' | 'github' | 'jira';
  /** GitHub repo (`owner/repo`) when defectTarget=github. */
  defectRepo?: string;
  /** Jira project key when defectTarget=jira. */
  defectProject?: string;
  /** Cancel signal — propagated to the LLM call. */
  cancelSignal?: AbortSignal;
  /** Shared layered-configuration selectors supplied by the CLI. */
  configSelection?: ConfigSelection;
}

export interface ExploreCommandResult {
  exitCode: ExitCode;
  workflowId?: string;
  charter?: ExploreCharterOutput['charter'];
  findings?: ExploreCharterOutput['findings'];
  /** Single-snapshot findings are hypotheses until independently replayed. */
  findingsVerification?: 'unverified';
  /**
   * Seconds from workflow start to the charter being ready, measured by the
   * runtime's wall clock. Never taken from the model.
   */
  durationActual?: number;
  /** ULID of the workflow row (same as workflowId; kept for symmetry). */
  defectsFiled?: number;
  error?: { code: string; message: string; requestId?: string };
}

const GLYPH = {
  ok: '✓',
  failed: '✗',
  warn: '⚠',
  finding: '⚑',
} as const;

function renderTextLine(line: string): string {
  return line + '\n';
}

/**
 * Run the explore.charter skill and render its output honestly as an
 * exploration charter plus unverified hypotheses (defect 10).
 *
 * Current scope: the explore.charter skill is single-call (see
 * skills/explore/charter.ts for the rationale). The runtime captures
 * one initial DOM snapshot before calling the skill so the LLM has
 * real-app grounding. No browser session runs, so:
 *   - elapsed time is measured here, never taken from the model;
 *   - hypotheses are not filed by default. `fileHypotheses` files them to
 *     the stdout target only, marked as hypotheses; external targets stay
 *     blocked until findings can be reproduced.
 * A real exploratory browser loop is v0.7 roadmap scope.
 */
export async function runExplore(opts: ExploreCommandOptions): Promise<ExploreCommandResult> {
  const cwd = path.resolve(opts.cwd ?? process.cwd());

  if (!opts.url || opts.url.trim().length === 0) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.explore.no_url',
        message: 'must provide a URL to explore (positional argument).',
      },
    };
  }

  const qairaDir = path.join(cwd, '.qaira');
  if (!existsSync(qairaDir) && opts.storage === undefined) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.explore.not_initialized',
        message: `${cwd} is not a Qaira project — run \`qaira init\` first.`,
      },
    };
  }

  // Validate --duration BEFORE opening storage or creating a workflow row,
  // so a bad value is a clean USER_ERROR and never leaves an orphaned
  // "running" workflow in the audit log.
  if (opts.duration !== undefined) {
    const d = opts.duration;
    if (!Number.isFinite(d) || !Number.isInteger(d) || d < 60) {
      return {
        exitCode: ExitCode.USER_ERROR,
        error: {
          code: 'qaira.explore.invalid_duration',
          message: `--duration must be a whole number of seconds ≥ 60 (got ${String(d)}).`,
        },
      };
    }
  }

  const config = loadCommandConfig(cwd, opts.configSelection);
  // The charter is model work: stop before capturing anything (defect 4).
  const keyCheck = llmKeyCheck(opts.llm, config?.llm);
  if (!keyCheck.ok) {
    return {
      exitCode: ExitCode.LLM_ERROR,
      error: { code: API_KEY_MISSING, message: keyCheck.message },
    };
  }
  const memory = loadProjectMemory(cwd);
  const mode: Mode = opts.mode ?? config?.mode ?? 'LITE';

  const ownsStorage = opts.storage === undefined;
  const storage =
    opts.storage ?? Storage.open(path.join(qairaDir, 'workflows.db'), { skipMigrations: false });
  const auditLogger = new AuditLogger(storage.db);
  const workflowsRepo = new WorkflowsRepository(storage.db);
  const llm = resolveLlmClient(opts.llm, config?.llm);

  const writeOut = (line: string): void => {
    if (opts.quiet === true) return;
    if (opts.json === true) {
      process.stdout.write(JSON.stringify({ kind: 'log', line }) + '\n');
    } else {
      process.stdout.write(renderTextLine(line));
    }
  };

  try {
    // Step 1 — workflow lifecycle: create row + audit.
    // The only source of elapsed time: the runtime's own clock.
    const startedAtMs = Date.now();
    const workflowId = ulid();
    const now = new Date(startedAtMs).toISOString();
    const workflowArgs = {
      url: opts.url,
      duration: opts.duration ?? 600,
      focus: opts.focus ?? null,
      charterOnly: opts.charterOnly === true,
      noDefects: opts.noDefects === true,
      fileHypotheses: opts.fileHypotheses === true,
    };
    workflowsRepo.create({
      id: workflowId,
      command: 'explore',
      args: workflowArgs,
      state: 'running',
      mode,
      status: 'running',
      blockedReason: null,
      cost: { tokens: 0, usdCents: 0 },
      createdAt: now,
      updatedAt: now,
      finishedAt: null,
    });
    auditLogger.append({
      workflowId,
      phase: 'ORCHESTRATION',
      skillId: null,
      event: 'workflow.created',
      payload: {
        command: 'explore',
        mode,
        args: workflowArgs,
      },
      actor: 'system',
    });

    writeOut(`workflow: ${workflowId}`);
    writeOut('');

    // Step 2 — pre-skill page capture, also on --charter-only: a charter
    // written from the URL alone is guesswork (V6-22).
    let pageSnapshot:
      | { url: string; html?: string; consoleErrors: string[]; title?: string }
      | undefined;
    writeOut('Capturing initial page snapshot...');
    const captureFn = opts.capturePageSnapshot ?? defaultCapturePageSnapshot;
    try {
      const captured = (await captureFn({ url: opts.url, cwd })) as {
        url: string;
        html?: string;
        consoleErrors?: string[];
        title?: string;
      } | null;
      if (captured !== null) {
        pageSnapshot = {
          url: captured.url,
          consoleErrors: captured.consoleErrors ?? [],
          ...(captured.html !== undefined ? { html: captured.html } : {}),
          ...(captured.title !== undefined ? { title: captured.title } : {}),
        };
        writeOut(`  ${GLYPH.ok} captured (${pageSnapshot.html?.length ?? 0} chars HTML)`);
      } else {
        writeOut(`  ${GLYPH.warn} capture returned null — proceeding without snapshot`);
      }
    } catch (err) {
      const code = err instanceof PageCaptureError ? err.code : 'qaira.explore.capture_failed';
      writeOut(`  ${GLYPH.warn} ${code}: ${(err as Error).message} — proceeding without snapshot`);
      // Don't bail — explore can still produce a useful charter.
    }
    writeOut('');

    // Step 3 — explore.charter skill.
    writeOut('Generating exploration charter and hypotheses (one model call)...');
    const skillInput: ExploreCharterInputType = {
      url: opts.url,
      duration: opts.duration ?? 600,
      ...(opts.focus !== undefined ? { focus: opts.focus } : {}),
      riskHotspots: riskHotspotsFromMemory(memory),
      knownBugs: [],
      ...(pageSnapshot !== undefined ? { pageSnapshot } : {}),
    };
    const skillCtx = {
      workflowId,
      projectMemory: '',
      prior: {},
      auditLogger,
      llm,
      beforeModelCall: costCapGuard({
        db: storage.db,
        auditLogger,
        workflowId,
        cap: capFromConfig(config),
      }),
      ...(opts.cancelSignal !== undefined ? { cancelSignal: opts.cancelSignal } : {}),
      ...(memory !== null ? { qairaMemoryFull: memory } : {}),
    };
    const runner = new SkillRunner();
    let exploreOutput: ExploreCharterOutput;
    try {
      const result = await runner.run(exploreCharterSkill, skillCtx, skillInput);
      exploreOutput = result.output;
      // Surface low confidence instead of silently discarding it — explore
      // is advisory, so we warn rather than gate, but the user should know
      // when the charter/findings are shaky.
      if (result.confidence < 0.6 && !opts.quiet && opts.json !== true) {
        writeOut(
          `${GLYPH.warn} low confidence (${result.confidence.toFixed(2)}) — review the ` +
            `charter and findings carefully before acting on them.`,
        );
      }
    } catch (err) {
      const message = (err as Error).message ?? String(err);
      workflowsRepo.update(workflowId, {
        status: 'failed',
        blockedReason: message,
        finishedAt: new Date().toISOString(),
      });
      // The message is printed once, as the command's error (defect 9a).
      writeOut(`${GLYPH.failed} explore.charter failed`);
      return {
        // A rejected key is an LLM error, not a Qaira bug (defect 4).
        exitCode: isLlmFailure(err) ? ExitCode.LLM_ERROR : ExitCode.INTERNAL,
        workflowId,
        error: keyRejectedError(auditLogger, workflowId, message) ?? {
          code: 'qaira.explore.charter_failed',
          message,
        },
      };
    }

    // Measured once the charter is ready; defect filing below is not part
    // of the exploration and is excluded.
    const elapsedMs = Date.now() - startedAtMs;
    const durationActual = elapsedMs / 1000;

    writeOut(`Exploration charter and hypotheses — ready in ${formatDuration(durationActual)}`);
    writeOut(
      '  No browser session was run: the model saw one page snapshot, and nothing below ' +
        'has been executed or reproduced.',
    );
    writeOut(`  ${GLYPH.ok} mission: ${exploreOutput.charter.mission}`);
    writeOut(`  Areas: ${exploreOutput.charter.areasToProbe.join('; ')}`);
    writeOut(`  Techniques: ${exploreOutput.charter.techniques.join(', ')}`);
    writeOut('');

    // Step 4 — persist Charter.json + SessionNotes.md.
    const specsDir = path.join(qairaDir, 'specs', workflowId);
    mkdirSync(specsDir, { recursive: true });
    const charterPath = path.join(specsDir, 'Charter.json');
    writeFileSync(charterPath, JSON.stringify(exploreOutput.charter, null, 2) + '\n');
    const notesPath = path.join(specsDir, 'SessionNotes.md');
    writeFileSync(notesPath, renderSessionNotesMarkdown(exploreOutput, durationActual));
    writeOut(`Persisted ${path.relative(cwd, charterPath)}`);
    writeOut(`Persisted ${path.relative(cwd, notesPath)}`);
    writeOut('');

    // Charter-only short-circuit: stop before findings + filing.
    if (opts.charterOnly === true) {
      finalize('succeeded');
      return {
        exitCode: ExitCode.SUCCESS,
        workflowId,
        charter: exploreOutput.charter,
        findings: [],
        defectsFiled: 0,
        durationActual,
      };
    }

    // Step 5 — render the hypotheses summary.
    const findings = exploreOutput.findings;
    const sevCount = countBySeverity(findings);
    writeOut(
      `Unverified hypotheses: ${findings.length}` +
        (findings.length > 0 ? ` (${sevSummary(sevCount)})` : ''),
    );
    for (const f of findings) {
      writeOut(`  ${GLYPH.finding} [UNVERIFIED/${f.severity.toUpperCase()}] ${f.title}`);
    }
    writeOut('');

    // Step 6 — file nothing unless explicitly asked; never file unverified
    // hypotheses to external targets.
    let defectsFiled = 0;
    const target = opts.defectTarget ?? config?.defects?.target ?? 'stdout';
    if (target !== 'stdout' && findings.length > 0) {
      writeOut(
        `${GLYPH.warn} External defect filing is disabled for unverified exploratory hypotheses. ` +
          'Reproduce the finding independently before filing it.',
      );
    } else if (opts.noDefects === true || findings.length === 0) {
      if (findings.length > 0 && opts.noDefects === true) {
        writeOut('Skipping defect filing (--no-defects).');
      }
    } else if (opts.fileHypotheses !== true) {
      writeOut(
        'Hypotheses were not filed as defects. Reproduce one first, or pass ' +
          '--file-hypotheses to file them to stdout marked as hypotheses.',
      );
    } else {
      const repo = opts.defectRepo ?? config?.defects?.repo;
      const project = opts.defectProject ?? config?.defects?.project;
      writeOut(`Filing hypotheses as defects (target: ${target}, --file-hypotheses)...`);

      const mcpClient = opts.mcpClient;

      for (const f of findings) {
        const filed = await fileFindingAsDefect({
          finding: f,
          workflowId,
          target,
          repo,
          project,
          mcpClient,
          llm,
          auditLogger,
          memory,
        });
        if (filed.success) {
          defectsFiled++;
          const idLabel = filed.id ?? 'filed';
          const urlSuffix = filed.url !== undefined ? ` → ${filed.url}` : '';
          writeOut(`  ${GLYPH.ok} ${idLabel}: ${f.title}${urlSuffix}`);
        } else {
          writeOut(`  ${GLYPH.failed} ${f.title} — ${filed.error ?? 'unknown failure'}`);
        }
      }
    }

    finalize('succeeded');
    return {
      exitCode: findings.length === 0 ? ExitCode.SUCCESS : ExitCode.SUCCESS,
      workflowId,
      charter: exploreOutput.charter,
      findings,
      findingsVerification: 'unverified',
      defectsFiled,
      durationActual,
    };

    // ── helpers scoped to this run ────────────────────────────────
    function finalize(status: 'succeeded' | 'failed'): void {
      // Roll the real LLM spend (summed from the audit log) onto the
      // workflow's cost row so `qaira history` doesn't show $0 for every
      // explore run.
      const spend = new CostTracker(storage.db).current(workflowId);
      workflowsRepo.update(workflowId, {
        status,
        costUsdCents: spend.usdCents,
        finishedAt: new Date().toISOString(),
      });
      auditLogger.append({
        workflowId,
        phase: 'ORCHESTRATION',
        skillId: null,
        event: status === 'succeeded' ? 'workflow.completed' : 'workflow.failed',
        payload: { elapsedMs },
        actor: 'system',
      });
    }
  } finally {
    if (ownsStorage) storage.close();
  }
}

// ── helpers ────────────────────────────────────────────────────────

function riskHotspotsFromMemory(mem: ReturnType<typeof loadProjectMemory> | null): string[] {
  if (!mem) return [];
  for (const [heading, body] of mem.sections.entries()) {
    if (/risk\s*hotspots/i.test(heading)) {
      return body
        .split('\n')
        .map((l: string) => l.trim())
        .filter((l: string) => l.startsWith('- '))
        .map((l: string) => l.slice(2).trim())
        .filter((s: string) => s.length > 0);
    }
  }
  return [];
}

function countBySeverity(findings: readonly Finding[]): Record<string, number> {
  const out: Record<string, number> = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const f of findings) {
    out[f.severity] = (out[f.severity] ?? 0) + 1;
  }
  return out;
}

function sevSummary(counts: Record<string, number>): string {
  const parts: string[] = [];
  for (const sev of ['critical', 'high', 'medium', 'low'] as const) {
    if ((counts[sev] ?? 0) > 0) parts.push(`${counts[sev]} ${sev}`);
  }
  return parts.join(', ');
}

function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds - m * 60);
  if (m === 0) return `${s}s`;
  return `${m}m ${s}s`;
}

function renderSessionNotesMarkdown(out: ExploreCharterOutput, durationActual: number): string {
  const lines: string[] = [];
  lines.push(`# Exploration charter and hypotheses`);
  lines.push('');
  lines.push(
    '> No browser session was run. The model saw one page snapshot; the probes and ' +
      'hypotheses below have not been executed or reproduced.',
  );
  lines.push('');
  lines.push(`**Mission:** ${out.charter.mission}`);
  lines.push('');
  lines.push(`**Elapsed (measured by Qaira):** ${formatDuration(durationActual)}`);
  lines.push('');
  lines.push('## Planned probes');
  lines.push('');
  // Model-supplied timestamps are deliberately not rendered: nothing ran.
  for (const n of out.sessionNotes) {
    // No severity → just "HYPOTHESIS" (it read "UNKNOWN HYPOTHESIS", live test).
    const flag = n.isFinding
      ? ` **${n.findingSeverity !== undefined ? `${n.findingSeverity.toUpperCase()} ` : ''}HYPOTHESIS**`
      : '';
    lines.push(`- _(${n.area})_${flag}: ${n.observation}`);
    if (n.reproSteps && n.reproSteps.length > 0) {
      for (const s of n.reproSteps) lines.push(`  - ${s}`);
    }
  }
  if (out.findings.length > 0) {
    lines.push('');
    lines.push('## Hypotheses (unverified)');
    lines.push('');
    for (const f of out.findings) {
      lines.push(`### ${f.id}: ${f.title} (${f.severity})`);
      lines.push('');
      lines.push(f.description);
      lines.push('');
      lines.push('**Steps to check:**');
      for (const s of f.reproSteps) lines.push(`1. ${s}`);
      lines.push('');
      lines.push(`**Expected:** ${f.expectedBehavior}`);
      lines.push(`**Suspected:** ${f.actualBehavior}`);
      lines.push('');
    }
  }
  return lines.join('\n');
}

interface FileFindingArgs {
  finding: Finding;
  workflowId: string;
  target: 'stdout' | 'github' | 'jira';
  repo: string | undefined;
  project: string | undefined;
  mcpClient: McpClient | undefined;
  llm: LlmClientLike;
  auditLogger: AuditLogger;
  memory: ReturnType<typeof loadProjectMemory> | null;
}

/** Labels every filed exploratory hypothesis carries, whatever defect.create returns. */
const HYPOTHESIS_LABELS = ['hypothesis', 'unverified'] as const;

/**
 * Run defect.create on a single finding to produce a markdown body,
 * mark it as an unverified hypothesis, then call fileDefect to file it.
 * Returns the populated `filed` block.
 *
 * Two LLM calls are made per finding:
 *   1. defect.create — body generation
 *   2. (none — fileDefect is a runtime-only call, no LLM)
 *
 * v0.5 may collapse defect.create into a batch call to save cost
 * when the finding list is long; v0.1 keeps it simple.
 */
async function fileFindingAsDefect(
  args: FileFindingArgs,
): Promise<{ success: boolean; id?: string; url?: string; error?: string }> {
  const skillInput: DefectCreateInputType = {
    source: 'exploratory_finding',
    context: {
      workflowId: args.workflowId,
      requirementIds: [],
      findingDescription: args.finding.description,
      reproSteps: args.finding.reproSteps,
      expectedBehavior: args.finding.expectedBehavior,
      actualBehavior: args.finding.actualBehavior,
      severity: args.finding.severity,
      attachments: args.finding.attachments,
    },
    target: {
      integration: args.target,
      ...(args.repo !== undefined ? { repo: args.repo } : {}),
      ...(args.project !== undefined ? { project: args.project } : {}),
      labels: [...HYPOTHESIS_LABELS],
    },
  };
  const ctx = {
    workflowId: args.workflowId,
    projectMemory: '',
    prior: {},
    auditLogger: args.auditLogger,
    llm: args.llm,
    ...(args.memory !== null ? { qairaMemoryFull: args.memory } : {}),
  };
  let defectOutput;
  try {
    const result = await new SkillRunner().run(defectCreateSkill, ctx, skillInput);
    defectOutput = result.output;
  } catch (err) {
    return { success: false, error: (err as Error).message };
  }

  // Enforced here rather than trusted to the prompt: a filed hypothesis must
  // never read as a reproduced defect.
  const title = defectOutput.defect.title.startsWith('[Hypothesis]')
    ? defectOutput.defect.title
    : `[Hypothesis] ${defectOutput.defect.title}`;
  const labels = [...new Set([...defectOutput.defect.labels, ...HYPOTHESIS_LABELS])];

  const filed = await fileDefect({
    defect: { ...defectOutput.defect, title, labels },
    target: {
      integration: args.target,
      ...(args.repo !== undefined ? { repo: args.repo } : {}),
      ...(args.project !== undefined ? { project: args.project } : {}),
    },
    ...(args.mcpClient !== undefined ? { mcpClient: args.mcpClient } : {}),
    auditLogger: args.auditLogger,
    workflowId: args.workflowId,
  });

  return {
    success: filed.success,
    ...(filed.id !== undefined ? { id: filed.id } : {}),
    ...(filed.url !== undefined ? { url: filed.url } : {}),
    ...(filed.error !== undefined ? { error: filed.error } : {}),
  };
}
