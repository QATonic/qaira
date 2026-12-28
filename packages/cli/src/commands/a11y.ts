import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  ArtifactsRepository,
  AuditLogger,
  AxeRunError,
  fileDefect,
  loadProjectMemory,
  McpClient,
  McpServersRepository,
  runAxe as defaultRunAxe,
  SkillRunner,
  Storage,
  WorkflowsRepository,
  type AxeFinding,
  type LlmClientLike,
  costCapGuard,
} from '@qaira/runtime';
import {
  type A11yAuditOutput,
  type A11yTriagedIssue,
  type McpServerConfig,
  type Mode,
  ulid,
} from '@qaira/shared';
import {
  auditA11ySkill,
  defectCreateSkill,
  type A11yAuditInputType,
  type DefectCreateInputType,
} from '@qaira/skills';
import { ExitCode } from '../exit-codes.js';
import { loadCommandConfig, type ConfigSelection } from '../config-loader.js';
import { getQairaVersion } from '../version.js';
import { capFromConfig, llmKeyCheck, resolveLlmClient, warnAiSkipped } from '../llm.js';

export interface A11yCommandOptions {
  /** Project directory; defaults to cwd. */
  cwd?: string;
  /** URL to scan. Required. */
  url: string;
  /** WCAG conformance target (default 'AA'). */
  wcagLevel?: 'A' | 'AA' | 'AAA';
  /** axe tags override (default ['wcag2a','wcag2aa']). */
  tags?: string[];
  /** Skip defect.create + filing for triaged issues. */
  noDefects?: boolean;
  /** Override mode (defaults to config or LITE). */
  mode?: Mode;
  json?: boolean;
  quiet?: boolean;
  /** Inject the LLM client (tests pass MockLlmClient). */
  llm?: LlmClientLike;
  /** Inject Storage (tests pass an in-memory instance). */
  storage?: Storage;
  /**
   * Inject the axe runner (tests pass a stub returning fixed violations
   * without needing @axe-core/playwright). Production uses the bundled
   * axe-runner.mjs subprocess.
   */
  runAxe?: (opts: {
    url: string;
    cwd: string;
    tags?: readonly string[];
    onRedirect?: (finalUrl: string) => void;
  }) => Promise<AxeFinding[]>;
  /** Override the McpClient used for filing defects. */
  mcpClient?: McpClient;
  /** Defect filing target. Defaults to 'stdout'. */
  defectTarget?: 'stdout' | 'github' | 'jira';
  defectRepo?: string;
  defectProject?: string;
  /** Cancel signal — propagated to the axe subprocess + LLM. */
  cancelSignal?: AbortSignal;
  /** Shared layered-configuration selectors supplied by the CLI. */
  configSelection?: ConfigSelection;
}

export interface A11yCommandResult {
  exitCode: ExitCode;
  workflowId?: string;
  issues?: A11yTriagedIssue[];
  /** Total axe findings (violations + incomplete + best-practice). */
  findingCount?: number;
  /** Real WCAG violations only — these drive the exit code. */
  violationCount?: number;
  /** Every axe finding with all affected nodes (the raw source of truth, for --json). */
  findings?: AxeFinding[];
  defectsFiled?: number;
  error?: { code: string; message: string };
}

const GLYPH = { ok: '✓', failed: '✗', warn: '⚠', issue: '⚑' } as const;

/** How many target selectors the untriaged listing shows per finding. */
const MAX_TARGETS_SHOWN = 3;

/**
 * One raw axe finding as shown when AI triage is unavailable (defect 9b):
 * the rule, how many elements it affects with the first few selectors, and
 * axe's help link. --json carries every node.
 */
export function formatRawFinding(f: AxeFinding): string[] {
  const lines = [`  ${GLYPH.issue} [${f.kind}/${f.impact ?? 'unknown'}] ${f.id}: ${f.description}`];
  const targets = f.nodes.map((n) => n.target.join(' '));
  if (targets.length > 0) {
    const shown = targets.slice(0, MAX_TARGETS_SHOWN).join(', ');
    const more =
      targets.length > MAX_TARGETS_SHOWN ? ` (+${targets.length - MAX_TARGETS_SHOWN} more)` : '';
    const noun = targets.length === 1 ? 'element' : 'elements';
    lines.push(`      ${targets.length} ${noun}: ${shown}${more}`);
  }
  if (f.helpUrl.length > 0) lines.push(`      ${f.helpUrl}`);
  return lines;
}

/**
 * `qaira a11y <url>` — deterministic axe-core accessibility scan, then
 * LLM triage of the results, then defect filing.
 *
 * Flow: runAxe (source of truth) → audit.a11y skill (prioritize + WCAG
 * + remediation) → persist report → file defects (stdout default). Exits
 * TESTS_FAILED (7) when any violation is found so it's CI-gateable; clean
 * scan = SUCCESS; axe/playwright missing = TOOL_ERROR.
 */
export async function runA11y(opts: A11yCommandOptions): Promise<A11yCommandResult> {
  const cwd = path.resolve(opts.cwd ?? process.cwd());

  if (!opts.url || opts.url.trim().length === 0) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.a11y.no_url',
        message: 'must provide a URL to scan (positional argument).',
      },
    };
  }

  const qairaDir = path.join(cwd, '.qaira');
  if (!existsSync(qairaDir) && opts.storage === undefined) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.a11y.not_initialized',
        message: `${cwd} is not a Qaira project — run \`qaira init\` first.`,
      },
    };
  }

  const config = loadCommandConfig(cwd, opts.configSelection);
  const memory = loadProjectMemory(cwd);
  const mode: Mode = opts.mode ?? config?.mode ?? 'LITE';
  const wcagLevel = opts.wcagLevel ?? 'AA';

  const ownsStorage = opts.storage === undefined;
  const storage =
    opts.storage ?? Storage.open(path.join(qairaDir, 'workflows.db'), { skipMigrations: false });
  const auditLogger = new AuditLogger(storage.db);
  const workflowsRepo = new WorkflowsRepository(storage.db);
  const llm = resolveLlmClient(opts.llm, config?.llm);

  const writeOut = (line: string): void => {
    if (opts.quiet === true) return;
    if (opts.json === true) process.stdout.write(JSON.stringify({ kind: 'log', line }) + '\n');
    else process.stdout.write(line + '\n');
  };

  const finalize = (workflowId: string, status: 'succeeded' | 'failed'): void => {
    workflowsRepo.update(workflowId, { status, finishedAt: new Date().toISOString() });
    auditLogger.append({
      workflowId,
      phase: 'ORCHESTRATION',
      skillId: null,
      event: status === 'succeeded' ? 'workflow.completed' : 'workflow.failed',
      payload: {},
      actor: 'system',
    });
  };

  try {
    // Step 1 — workflow row + audit.
    const workflowId = ulid();
    const now = new Date().toISOString();
    const args = { url: opts.url, wcagLevel, noDefects: opts.noDefects === true };
    workflowsRepo.create({
      id: workflowId,
      command: 'a11y',
      args,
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
      payload: { command: 'a11y', mode, args },
      actor: 'system',
    });
    writeOut(`workflow: ${workflowId}`);
    writeOut('');

    // Step 2 — deterministic axe scan (the source of truth). Returns all
    // findings tagged by bucket: violation / incomplete / best_practice.
    // --tags replaces the WCAG level's tags, so name what is actually scanned.
    writeOut(
      `Running axe-core accessibility scan (${opts.tags !== undefined ? `axe tags: ${opts.tags.join(', ')}` : `WCAG ${wcagLevel}`})...`,
    );
    const runAxeFn = opts.runAxe ?? defaultRunAxe;
    const tags = opts.tags ?? wcagTagsFor(wcagLevel);
    let findings: AxeFinding[];
    // A redirect (usually to a login page) means the scan covered that page,
    // which used to go unreported (live test).
    let redirect: string | undefined;
    try {
      findings = await runAxeFn({
        url: opts.url,
        cwd,
        tags,
        onRedirect: (finalUrl) => {
          redirect = finalUrl;
        },
      });
      if (redirect !== undefined) {
        writeOut(
          `  ${GLYPH.warn} ${opts.url} redirected to ${redirect}; the scan covers that page. ` +
            'A page behind a login cannot be scanned directly yet.',
        );
      }
    } catch (err) {
      const code = err instanceof AxeRunError ? err.code : 'qaira.a11y.scan_failed';
      const message = (err as Error).message ?? String(err);
      finalize(workflowId, 'failed');
      // Printed once, as the command's error (V6-26).
      // Missing deps / scan failure → TOOL_ERROR (external tool problem).
      return { exitCode: ExitCode.TOOL_ERROR, workflowId, error: { code, message } };
    }
    const violationCount = findings.filter((f) => f.kind === 'violation').length;
    const incompleteCount = findings.filter((f) => f.kind === 'incomplete').length;
    const bestPracticeCount = findings.filter((f) => f.kind === 'best_practice').length;
    writeOut(
      `  ${GLYPH.ok} scan complete — ${violationCount} violation(s), ` +
        `${incompleteCount} needs-review, ${bestPracticeCount} best-practice`,
    );
    writeOut('');

    const specsDir = path.join(qairaDir, 'specs', workflowId);
    // Write the report and record it as an artifact, so evidence bundles carry
    // it (live test: bundles had no artifacts).
    const writeReport = (report: Record<string, unknown>): void => {
      mkdirSync(specsDir, { recursive: true });
      const text = JSON.stringify(report, null, 2) + '\n';
      writeFileSync(path.join(specsDir, 'A11yReport.json'), text);
      new ArtifactsRepository(storage.db).recordOnce({
        workflowId,
        skillId: 'audit.a11y',
        type: 'A11yReport',
        path: `.qaira/specs/${workflowId}/A11yReport.json`,
        contentHash: createHash('sha256').update(text).digest('hex'),
        confidence: 1,
      });
    };

    // Step 3 — clean scan short-circuit (no findings of any kind).
    if (findings.length === 0) {
      writeReport({ url: opts.url, wcagLevel, findings: [], issues: [] });
      writeOut('No accessibility issues found.');
      finalize(workflowId, 'succeeded');
      return {
        exitCode: ExitCode.SUCCESS,
        workflowId,
        issues: [],
        findings: [],
        findingCount: 0,
        violationCount: 0,
        defectsFiled: 0,
      };
    }

    // Step 4 — LLM triage of ALL findings (kind preserved). On failure,
    // still report the raw axe result.
    const skillInput: A11yAuditInputType = {
      url: opts.url,
      wcagLevel,
      findings: findings.map((f) => ({
        kind: f.kind,
        id: f.id,
        impact: f.impact ?? null,
        description: f.description,
        help: f.help,
        helpUrl: f.helpUrl,
        tags: f.tags,
        nodes: f.nodes.map((n) => ({
          html: n.html,
          target: n.target,
          failureSummary: n.failureSummary,
        })),
      })),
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
    let triaged: A11yAuditOutput | null = null;
    // Without a key, skip triage up front and report the raw axe findings,
    // with the same one-line warning as run and snapshot check (defect 4).
    const keyCheck = llmKeyCheck(opts.llm, config?.llm);
    if (!keyCheck.ok) {
      if (opts.quiet !== true) warnAiSkipped(keyCheck);
    } else {
      // Only announced when it runs (it used to print without a key, live test).
      writeOut('Triaging findings (priority + WCAG mapping + remediation)...');
      try {
        const result = await new SkillRunner().run(auditA11ySkill, skillCtx, skillInput);
        triaged = result.output;
      } catch (err) {
        writeOut(
          `  ${GLYPH.warn} triage failed (${(err as Error).message}); reporting raw axe findings.`,
        );
      }
    }

    const issues: A11yTriagedIssue[] = triaged?.issues ?? [];

    // Step 5 — persist the report (raw axe findings + triaged issues).
    writeReport({ url: opts.url, wcagLevel, findings, issues });
    writeOut('');

    // Render in three labeled sections — only violations are defects.
    const violations = issues.filter((i) => i.kind === 'violation');
    const needsReview = issues.filter((i) => i.kind === 'incomplete');
    const bestPractice = issues.filter((i) => i.kind === 'best_practice');
    if (triaged !== null) {
      if (violations.length > 0) {
        writeOut(`Violations (${violations.length}) — must fix:`);
        for (const it of violations) {
          writeOut(`  ${GLYPH.issue} [${it.priority.toUpperCase()}] ${it.title} (${it.ruleId})`);
        }
      }
      if (needsReview.length > 0) {
        writeOut(`Needs manual review (${needsReview.length}) — axe couldn't be certain:`);
        for (const it of needsReview) {
          writeOut(`  ${GLYPH.warn} ${it.title} (${it.ruleId})`);
        }
      }
      if (bestPractice.length > 0) {
        writeOut(`Best practices (${bestPractice.length}) — recommendations:`);
        for (const it of bestPractice) {
          writeOut(`  • ${it.title} (${it.ruleId})`);
        }
      }
    } else {
      // No triage — list the raw axe findings with the elements they affect.
      for (const f of findings) for (const line of formatRawFinding(f)) writeOut(line);
    }
    writeOut('');

    // Step 6 — file defects (unless --no-defects). Only real VIOLATIONS
    // are filed as defects; incomplete + best-practice are reported but
    // not filed (they're not confirmed defects).
    let defectsFiled = 0;
    if (opts.noDefects !== true && violations.length > 0) {
      const target = opts.defectTarget ?? config?.defects?.target ?? 'stdout';
      const repo = opts.defectRepo ?? config?.defects?.repo;
      const project = opts.defectProject ?? config?.defects?.project;
      writeOut(`Filing ${violations.length} violation defect(s) (target: ${target})...`);

      let mcpClient = opts.mcpClient;
      if (target !== 'stdout' && mcpClient === undefined) {
        const repoMcp = new McpServersRepository(storage.db);
        const servers: McpServerConfig[] = repoMcp.list();
        mcpClient = new McpClient({
          servers,
          auditLogger,
          workflowId,
          clientVersion: getQairaVersion(),
        });
      }

      for (const issue of violations) {
        const filed = await fileIssueAsDefect({
          issue,
          url: opts.url,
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
          const urlSuffix = filed.url !== undefined ? ` → ${filed.url}` : '';
          writeOut(`  ${GLYPH.ok} ${filed.id ?? 'filed'}: ${issue.title}${urlSuffix}`);
        } else {
          writeOut(`  ${GLYPH.failed} ${issue.title} — ${filed.error ?? 'unknown failure'}`);
        }
      }
      if (mcpClient !== undefined && opts.mcpClient === undefined) await mcpClient.close();
    }

    finalize(workflowId, 'succeeded');
    // ONLY real violations gate the build. Incomplete + best-practice are
    // reported but never fail the command (per axe's own semantics).
    return {
      exitCode: violationCount > 0 ? ExitCode.TESTS_FAILED : ExitCode.SUCCESS,
      workflowId,
      issues,
      findings,
      findingCount: findings.length,
      violationCount,
      defectsFiled,
    };
  } finally {
    if (ownsStorage) storage.close();
  }
}

// ── helpers ─────────────────────────────────────────────────────────

function wcagTagsFor(level: 'A' | 'AA' | 'AAA'): string[] {
  if (level === 'A') return ['wcag2a', 'wcag21a'];
  if (level === 'AAA') return ['wcag2a', 'wcag2aa', 'wcag2aaa', 'wcag21a', 'wcag21aa'];
  return ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'];
}

interface FileIssueArgs {
  issue: A11yTriagedIssue;
  url: string;
  workflowId: string;
  target: 'stdout' | 'github' | 'jira';
  repo: string | undefined;
  project: string | undefined;
  mcpClient: McpClient | undefined;
  llm: LlmClientLike;
  auditLogger: AuditLogger;
  memory: ReturnType<typeof loadProjectMemory> | null;
}

/**
 * Turn one triaged a11y issue into a defect (defect.create + fileDefect)
 * — the same path `qaira explore` uses for findings.
 */
async function fileIssueAsDefect(
  args: FileIssueArgs,
): Promise<{ success: boolean; id?: string; url?: string; error?: string }> {
  const i = args.issue;
  const wcag = i.wcagCriterion !== undefined ? ` (WCAG ${i.wcagCriterion})` : '';
  const skillInput: DefectCreateInputType = {
    source: 'exploratory_finding',
    context: {
      workflowId: args.workflowId,
      requirementIds: [],
      findingDescription: `Accessibility: ${i.title}${wcag} [axe rule: ${i.ruleId}]`,
      reproSteps: [
        `Run an accessibility scan (axe-core) against ${args.url}.`,
        `Inspect the element(s): ${i.affectedSelectors.slice(0, 5).join(', ') || '(see report)'}.`,
      ],
      expectedBehavior: `The page conforms to the relevant WCAG${wcag} success criterion.`,
      actualBehavior: `axe-core rule \`${i.ruleId}\` (impact: ${i.axeImpact}) fails. ${i.remediation}`,
      severity: i.priority,
      attachments: [],
      environment: { url: args.url },
    },
    target: {
      integration: args.target,
      ...(args.repo !== undefined ? { repo: args.repo } : {}),
      ...(args.project !== undefined ? { project: args.project } : {}),
      labels: ['accessibility', 'a11y'],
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

  // Every a11y defect names its axe rule in the title (only some did, live test).
  const rule = `[axe rule: ${i.ruleId}]`;
  const defect = defectOutput.defect.title.includes(rule)
    ? defectOutput.defect
    : { ...defectOutput.defect, title: `${defectOutput.defect.title} ${rule}` };
  const filed = await fileDefect({
    defect,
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
