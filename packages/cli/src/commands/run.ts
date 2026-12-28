import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  AuditLogger,
  createGeneratedTestPreparer,
  failureReasonCode,
  generationErrorCode,
  capturePageSnapshot as defaultCapturePageSnapshot,
  loadProjectMemory,
  Orchestrator,
  type LlmClientLike,
  type McpClient,
  type OrchestratorEvent,
  type PageSnapshot,
  type PlaywrightSubprocessAdapter,
  Storage,
  TestResultsRepository,
} from '@qaira/runtime';
import { type Mode, type TestResultRow } from '@qaira/shared';
import { skills } from '@qaira/skills';
import { ExitCode } from '../exit-codes.js';
import { buildRunSummary, renderRunSummary, type RunSummary } from './run-summary.js';
import { loadCommandConfig, type ConfigSelection } from '../config-loader.js';
import {
  isLlmFailure,
  keyRejectedError,
  llmKeyCheck,
  resolveLlmClient,
  warnAiSkipped,
  capFromConfig,
} from '../llm.js';
import { defectMcpClient, defectTargetArgs } from '../defect-filing.js';
import { getQairaVersion } from '../version.js';

export interface RunCommandOptions {
  /** Project directory (defaults to cwd). */
  cwd?: string;
  /** Test file glob/pattern (positional). Optional. */
  pattern?: string;
  /** Skip LLM classification of failures. */
  noClassify?: boolean;
  /** Skip auto-healing on locator failures. When unset, a failure
   * classified `heal_locator` routes the FSM through the `healing`
   * state (W5-T1), which captures the page + runs heal.locator. */
  noHeal?: boolean;
  /** Skip defect creation. When unset, a failure classified
   * `create_defect` routes the FSM through the `defect_triage` state,
   * which runs defect.create + files the defect (stdout by default). */
  noDefect?: boolean;
  /** Inject the MCP client a GitHub/Jira `defects.target` files through (tests). */
  mcpClient?: McpClient;
  /** Skip the post-heal re-verify run. By default, after a locator is
   * auto-applied, the FSM loops healing → running to confirm the fix. */
  noHealVerify?: boolean;
  /** Retry failed tests N times before classifying as failed. */
  retry?: number;
  /** Playwright workers count (passed via --workers=N). */
  workers?: number;
  /** Arguments after `--` on the command line, passed to Playwright unchanged. */
  playwrightArgs?: string[];
  /** Headed-mode flag (Playwright --headed). */
  headed?: boolean;
  /**
   * Enable xray network capture. `true` (bare `--xray`) uses the configured
   * level (default summary); a string sets the level explicitly. Undefined
   * falls back to `xray.enabled` in config.
   */
  xray?: boolean | 'headers' | 'summary' | 'full';
  /**
   * Under --xray-strict, a UI-green run with a backend fail-signal divergence
   * (ERROR_RESPONSE / STATUS_CHANGED) returns exit 6 instead of 0. Implies xray
   * capture is on for the run.
   */
  xrayStrict?: boolean;
  /** Attach to an existing workflow id (otherwise creates a run-only one). */
  workflowId?: string;
  /** Override mode (defaults to config or LITE). */
  mode?: Mode;
  /** NDJSON output mode. */
  json?: boolean;
  /** Quiet mode. */
  quiet?: boolean;
  /** No-color flag. */
  noColor?: boolean;
  /** Inject the LLM client (tests pass MockLlmClient). */
  llm?: LlmClientLike;
  /** Inject Storage (tests pass an in-memory instance). */
  storage?: Storage;
  /** Inject the execution adapter (tests pin to a stub). */
  executionAdapter?: PlaywrightSubprocessAdapter;
  /** Inject the page-capture fn used by the healing state (tests stub it). */
  capturePageSnapshot?: (opts: { url: string; cwd: string }) => Promise<PageSnapshot | null>;
  /** Cancel signal — propagated to the subprocess. */
  cancelSignal?: AbortSignal;
  /** Shared layered-configuration selectors supplied by the CLI. */
  configSelection?: ConfigSelection;
}

export interface RunCommandResult {
  exitCode: ExitCode;
  workflowId?: string;
  /** ULID of the runs row produced by the adapter. */
  runId?: string;
  /** Captured orchestrator events (useful for tests). */
  events?: OrchestratorEvent[];
  /** Classifications, heal outcome, and filed defects (also emitted in --json). */
  summary?: RunSummary;
  /**
   * Every test of the run with its stored classification (null when it
   * passed or was not classified), read after classification so `--json`
   * consumers see the final labels.
   */
  testResults?: Array<{
    /** The stored result's id (for `read_test_result` and `qaira fix`). */
    id: string;
    testName: string;
    testFile: string;
    status: string;
    durationMs: number;
    classification: unknown;
    /** First line of the error, for failed and blocked tests. */
    error?: string;
  }>;
  /** Notices such as "AI step skipped: no API key …". */
  warnings?: string[];
  error?: { code: string; message: string; requestId?: string };
}

const GLYPH = {
  ok: '✓',
  failed: '✗',
  blocked: '⏸',
  warn: '⚠',
  flaky: '~',
  skipped: '○',
} as const;

function glyphForStatus(status: string): string {
  switch (status) {
    case 'passed':
      return GLYPH.ok;
    case 'failed':
      return GLYPH.failed;
    case 'flaky':
      return GLYPH.flaky;
    case 'skipped':
      return GLYPH.skipped;
    case 'blocked':
      return GLYPH.blocked;
    default:
      return ' ';
  }
}

interface ExecutionOutput {
  runId: string;
  runStatus: string;
  passedCount: number;
  failedCount: number;
  flakyCount: number;
  skippedCount: number;
  durationMs: number;
  testResults: TestResultRow[];
}

/**
 * Render the streaming text-mode output for a single event. Returns
 * `null` for events that don't produce a visible line in this mode.
 */
function renderTextLine(event: OrchestratorEvent): string | null {
  switch (event.kind) {
    case 'workflow_started':
      return `workflow: ${event.workflowId}\n\n`;
    case 'skill_completed': {
      if (event.skillId === 'execute.playwright') {
        const out = event.output as ExecutionOutput;
        const lines: string[] = [];
        lines.push(`Run ${out.runId} — ${out.runStatus}`);
        // Blocked tests (a declared missing contract or fixture) are coverage
        // gaps: shown beside the counts, never as failures.
        const blocked = out.testResults.filter((tr) => tr.status === 'blocked').length;
        lines.push(
          `  ${out.passedCount} passed, ${out.failedCount} failed, ${out.flakyCount} flaky, ${out.skippedCount} skipped` +
            (blocked > 0 ? `, ${blocked} blocked` : '') +
            ` (${(out.durationMs / 1000).toFixed(1)}s)`,
        );
        for (const tr of out.testResults) {
          lines.push(
            `  ${glyphForStatus(tr.status)} ${tr.testName} (${(tr.durationMs / 1000).toFixed(1)}s)`,
          );
          if (tr.status === 'blocked' && tr.errorMessage !== null) {
            lines.push(`      ${tr.errorMessage.split('\n')[0]!.replace(/^Error: /u, '')}`);
          }
        }
        return lines.join('\n') + '\n\n';
      }
      // Classifications, heals, and defects are reported once, from storage,
      // by renderRunSummary just before the closing line.
      return null;
    }
    case 'workflow_finished': {
      if (event.status === 'succeeded') return `\nDone. (${event.finalState})\n`;
      // The reason is printed once, as the command's error (defect 9a).
      if (event.status === 'failed') return `\n${GLYPH.failed} Workflow failed\n`;
      if (event.status === 'cancelled') return `\n${GLYPH.blocked} Workflow cancelled\n`;
      if (event.status === 'blocked')
        return `\n${GLYPH.blocked} Blocked: ${event.blockedReason ?? 'gate'}\n`;
      return null;
    }
    default:
      return null;
  }
}

/**
 * Map the run-row status (or workflow status on FSM failure) to a CLI
 * exit code per QAIRA_CLICommands.md §3:
 *   0 if all tests pass
 *   1 if any test fails
 *   3 if Playwright fails to start (errored runs)
 *   4 if classification LLM errors
 */
export function exitCodeForOutcome(
  workflowStatus: string,
  runStatus: string | undefined,
  reason: string | null,
): ExitCode {
  if (workflowStatus === 'cancelled') return ExitCode.CANCELLED;
  if (workflowStatus === 'failed') {
    if (generationErrorCode(reason)) return ExitCode.USER_ERROR;
    if (reason && /classify/i.test(reason)) return ExitCode.LLM_ERROR;
    // A key problem, model timeout or rate limit is an LLM error, never an
    // internal one (defect 4, live test H1).
    if (isLlmFailure(reason)) return ExitCode.LLM_ERROR;
    // Cost cap is a user-resolvable condition (raise the cap in config),
    // not a Qaira bug — map it to USER_ERROR rather than INTERNAL(5).
    if (reason && /cost[_ ]?cap/i.test(reason)) return ExitCode.USER_ERROR;
    return ExitCode.INTERNAL;
  }
  switch (runStatus) {
    case 'passed':
    case 'flaky': // tests recovered on retry — still a green run
      return ExitCode.SUCCESS;
    case 'mixed':
      // `mixed` = some passed + some SKIPPED, with ZERO failures
      // (playwright-adapter rollUpStatus). No test failed, so the CLI
      // contract ("exit 7 only if a test fails") means this is green.
      return ExitCode.SUCCESS;
    case 'failed':
      return ExitCode.TESTS_FAILED; // any test failed
    case 'errored':
      return ExitCode.TOOL_ERROR; // Playwright failed to start / no report
    default:
      return ExitCode.INTERNAL;
  }
}

interface PassWithDivergence {
  count: number;
  flagged: Array<{ test: string; summary: string }>;
}

/**
 * Read the `xray.diff` audit event the classifying handler writes when a
 * UI-green run had a backend fail-signal divergence. Returns null when xray
 * didn't run or found nothing.
 */
function readPassWithDivergence(db: Storage['db'], workflowId: string): PassWithDivergence | null {
  let row: { payload_json?: string } | undefined;
  try {
    row = db
      .prepare(
        `SELECT payload_json FROM audit_log
         WHERE workflow_id = ? AND event = 'xray.diff'
         ORDER BY timestamp DESC LIMIT 1`,
      )
      .get(workflowId) as { payload_json?: string } | undefined;
  } catch {
    return null; // pre-0.4 DB without the event, or query issue — non-fatal
  }
  if (row?.payload_json === undefined) return null;
  try {
    const payload = JSON.parse(row.payload_json) as {
      passWithDivergence?: boolean;
      count?: number;
      flagged?: Array<{ test: string; summary: string }>;
    };
    if (payload.passWithDivergence !== true) return null;
    return { count: payload.count ?? 0, flagged: payload.flagged ?? [] };
  } catch {
    return null;
  }
}

function indent(s: string): string {
  return s
    .split('\n')
    .map((l) => `      ${l}`)
    .join('\n');
}

export async function runRun(opts: RunCommandOptions): Promise<RunCommandResult> {
  const cwd = path.resolve(opts.cwd ?? process.cwd());

  const qairaDir = path.join(cwd, '.qaira');
  if (!existsSync(qairaDir) && opts.storage === undefined) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.run.not_initialized',
        message: `${cwd} is not a Qaira project — run \`qaira init\` first.`,
      },
    };
  }

  const ownsStorage = opts.storage === undefined;
  const storage =
    opts.storage ?? Storage.open(path.join(qairaDir, 'workflows.db'), { skipMigrations: false });
  const auditLogger = new AuditLogger(storage.db);

  // Load config before building the LLM client so `llm.provider`/`llm.model`
  // are honored. baseUrl + locatorPreference (read below) also come from it.
  const config = loadCommandConfig(cwd, opts.configSelection);
  const llm = resolveLlmClient(opts.llm, config.llm);
  // QAIRA.md reaches the skills exactly as in `qaira test`, so classify.result
  // sees the same project context whichever command ran the tests (defect 18).
  const memory = loadProjectMemory(cwd);
  // Running the suite needs no model. Without a key, behave exactly like
  // --no-classify and exit on the test results (defect 4).
  const keyCheck = llmKeyCheck(opts.llm, config.llm);
  const classifySkipped = !keyCheck.ok && opts.noClassify !== true;
  if (!keyCheck.ok && classifySkipped && opts.quiet !== true) warnAiSkipped(keyCheck);
  const args: Record<string, unknown> = {
    cwd,
    noClassify: opts.noClassify === true || classifySkipped,
    noHeal: opts.noHeal === true,
    noDefect: opts.noDefect === true,
    noHealVerify: opts.noHealVerify === true,
  };
  if (opts.pattern !== undefined) args['testPattern'] = opts.pattern;
  if (config.app?.baseUrl) args['baseUrl'] = config.app.baseUrl;
  args['locatorPreference'] = config.testing.locatorPreference;
  // testDir lets the healing state resolve the Playwright-report spec
  // path (relative to testDir) to a real on-disk file before patching.
  const testDir = config.testing.testDir;
  if (testDir) args['testDir'] = testDir;
  // Generated tests may import the project's fixtures module (preflight validation).
  if (config.testing.fixtures !== undefined) args['fixtures'] = config.testing.fixtures;
  if (config.testing.helpers !== undefined) args['helpers'] = config.testing.helpers;
  // File defects where `defects.target` says (it was ignored: always stdout).
  if (opts.noDefect !== true) Object.assign(args, defectTargetArgs(config.defects));
  const defectClient =
    opts.noDefect === true
      ? undefined
      : (opts.mcpClient ?? defectMcpClient(config.defects, storage, auditLogger));

  const extraArgs: string[] = [];
  if (typeof opts.workers === 'number') extraArgs.push(`--workers=${opts.workers}`);
  if (opts.headed === true) extraArgs.push('--headed');
  if (typeof opts.retry === 'number' && opts.retry > 0) {
    extraArgs.push(`--retries=${opts.retry}`);
  }
  // Arguments after `--` (e.g. `-g "login"`), passed to Playwright as is.
  if (opts.playwrightArgs !== undefined) extraArgs.push(...opts.playwrightArgs);
  if (extraArgs.length > 0) args['executionExtraArgs'] = extraArgs;

  // Resolve xray capture: the --xray flag overrides config. `--xray` (bare) and
  // `xray.enabled: true` both turn it on at the configured level; `--xray=LEVEL`
  // forces a level. `off` (or absent) leaves capture disabled.
  const xrayCfg = config.xray;
  const flagOn = opts.xray !== undefined && opts.xray !== false;
  // --xray-strict implies capture is on (you can't be strict about data you
  // didn't capture).
  const enabled = flagOn || opts.xrayStrict === true || xrayCfg?.enabled === true;
  if (enabled) {
    const cfgLevel = xrayCfg?.level && xrayCfg.level !== 'off' ? xrayCfg.level : 'summary';
    const level = typeof opts.xray === 'string' ? opts.xray : cfgLevel;
    const xrayArg: Record<string, unknown> = { level };
    if (typeof xrayCfg?.quiescenceMs === 'number') xrayArg['quiescenceMs'] = xrayCfg.quiescenceMs;
    if (Array.isArray(xrayCfg?.volatileParams)) xrayArg['volatileParams'] = xrayCfg.volatileParams;
    if (Array.isArray(xrayCfg?.ignoreHosts)) xrayArg['ignoreHosts'] = xrayCfg.ignoreHosts;
    if (Array.isArray(xrayCfg?.redact)) xrayArg['redact'] = xrayCfg.redact;
    args['xray'] = xrayArg;
  }

  // Wire the page-capture seam for the `healing` state unless the user
  // opted out with --no-heal. The injected stub wins (tests); otherwise
  // the real headless-Playwright capture. With --no-heal we leave it
  // unset so the healing handler skips gracefully.
  const capturePageSnapshot =
    opts.noHeal === true
      ? undefined
      : (opts.capturePageSnapshot ??
        ((o: { url: string; cwd: string }) =>
          defaultCapturePageSnapshot({ url: o.url, cwd: o.cwd })));

  const orchestrator = new Orchestrator({
    prepareGeneratedTests: createGeneratedTestPreparer({ cwd, version: getQairaVersion() }),
    storage,
    auditLogger,
    // The configured cap, not the default: `run` ignored it (V6-05).
    costCap: capFromConfig(config),
    llm,
    skills,
    ...(opts.executionAdapter !== undefined ? { executionAdapter: opts.executionAdapter } : {}),
    ...(capturePageSnapshot !== undefined ? { capturePageSnapshot } : {}),
    ...(defectClient !== undefined ? { mcpClient: defectClient } : {}),
  });

  const events: OrchestratorEvent[] = [];
  const onEvent = (event: OrchestratorEvent): void => {
    events.push(event);
    if (opts.quiet === true) return;
    if (opts.json === true) {
      process.stdout.write(JSON.stringify(event) + '\n');
    } else {
      // Report what the AI decided before the closing line (defect 14).
      if (event.kind === 'workflow_finished') {
        const text = renderRunSummary(buildRunSummary(storage.db, event.workflowId), {
          noDefect: opts.noDefect === true,
        });
        if (text.length > 0) process.stdout.write(text);
      }
      const line = renderTextLine(event);
      if (line !== null) process.stdout.write(line);
    }
  };

  // Precedence: explicit --mode flag > .qaira/config.yaml mode > LITE.
  // Without this, `qaira config set mode TRUST` had no effect on `run`,
  // so a confident auto-heal (which requires TRUST) never auto-applied.
  const mode: Mode = opts.mode ?? config.mode;

  try {
    // --workflow <id> resumes an interrupted run-only workflow from its
    // stored state (rebuilding prior from the audit log) instead of
    // starting a fresh one.
    let result;
    if (opts.workflowId !== undefined) {
      const resumeOpts: Parameters<Orchestrator['resumeWorkflow']>[1] = { onEvent };
      if (opts.cancelSignal !== undefined) resumeOpts.cancelSignal = opts.cancelSignal;
      if (memory !== null) resumeOpts.qairaMemoryFull = memory;
      try {
        result = await orchestrator.resumeWorkflow(opts.workflowId, resumeOpts);
      } catch (err) {
        const message = (err as Error).message ?? String(err);
        if (
          /not[_ ]found/i.test((err as { code?: string }).code ?? '') ||
          /not found/i.test(message)
        ) {
          return {
            exitCode: ExitCode.USER_ERROR,
            events,
            error: { code: 'qaira.run.workflow_not_found', message },
          };
        }
        // Another process holds the workflow (or a stopped one's lease has
        // not expired yet): a user-resolvable state, not a Qaira bug.
        if ((err as { code?: string }).code === 'qaira.orchestrator.already_running') {
          return {
            exitCode: ExitCode.USER_ERROR,
            events,
            error: { code: 'qaira.orchestrator.already_running', message },
          };
        }
        throw err;
      }
    } else {
      const startOpts: Parameters<Orchestrator['runOnly']>[0] = {
        command: 'run',
        mode,
        args,
        onEvent,
      };
      if (opts.cancelSignal !== undefined) startOpts.cancelSignal = opts.cancelSignal;
      if (memory !== null) startOpts.qairaMemoryFull = memory;
      result = await orchestrator.runOnly(startOpts);
    }

    const exec = result.outputs['execute.playwright'] as ExecutionOutput | undefined;
    const runStatus = exec?.runStatus;
    let exitCode = exitCodeForOutcome(result.status, runStatus, result.blockedReason);

    // xray pass-with-divergence: the UI passed but the backend diverged. The
    // classifying handler records an `xray.diff` audit event when this happens;
    // we warn always, and under --xray-strict escalate a clean pass to exit 6.
    if (exitCode === ExitCode.SUCCESS) {
      const divergence = readPassWithDivergence(storage.db, result.workflowId);
      if (divergence !== null) {
        if (opts.quiet !== true) {
          process.stderr.write(
            `⚠ xray: ${divergence.count} test(s) passed but the backend diverged from baseline:\n` +
              divergence.flagged.map((f) => `  · ${f.test}\n${indent(f.summary)}`).join('\n') +
              '\n',
          );
        }
        if (opts.xrayStrict === true) {
          exitCode = ExitCode.PASS_WITH_NETWORK_DIVERGENCE;
        }
      }
    }

    const summary = buildRunSummary(storage.db, result.workflowId);
    // Every non-zero exit says why, also in --json (live test: a failed run had
    // status "error" and no error object; an errored run printed nothing).
    const outcomeError =
      result.status === 'failed'
        ? (keyRejectedError(auditLogger, result.workflowId, result.blockedReason) ?? {
            code: failureReasonCode(result.blockedReason) ?? 'qaira.run.workflow_failed',
            message: result.blockedReason ?? 'workflow failed',
          })
        : exitCode === ExitCode.TOOL_ERROR
          ? {
              code: 'qaira.run.playwright_errored',
              // Tests ran but the runner failed afterwards (e.g. global
              // teardown threw): say so rather than "did not run" (Qaira-002).
              message:
                (exec?.passedCount ?? 0) + (exec?.flakyCount ?? 0) > 0
                  ? `The tests ran, but the Playwright run failed: ${summary.runError ?? 'non-zero exit'}`
                  : `Playwright did not run the tests: ${summary.runError ?? 'no report was produced'}`,
            }
          : exitCode === ExitCode.TESTS_FAILED
            ? {
                code: 'qaira.run.tests_failed',
                message: `${exec?.failedCount ?? 0} test(s) failed.`,
              }
            : undefined;
    const testResults =
      exec?.runId !== undefined
        ? new TestResultsRepository(storage.db).listByRun(exec.runId).map((t) => ({
            id: t.id,
            testName: t.testName,
            testFile: t.testFile,
            status: t.status,
            durationMs: t.durationMs,
            classification:
              (t.classification as { classification?: unknown } | null)?.classification ?? null,
            ...(t.errorMessage !== null && t.status !== 'passed'
              ? { error: t.errorMessage.split('\n')[0]! }
              : {}),
          }))
        : undefined;
    return {
      exitCode,
      workflowId: result.workflowId,
      ...(exec?.runId !== undefined ? { runId: exec.runId } : {}),
      events,
      summary,
      ...(testResults !== undefined ? { testResults } : {}),
      // The "AI step skipped" notice, for --json consumers too.
      ...(classifySkipped && !keyCheck.ok ? { warnings: [keyCheck.warning] } : {}),
      ...(outcomeError !== undefined ? { error: outcomeError } : {}),
    };
  } finally {
    if (defectClient !== undefined && opts.mcpClient === undefined) await defectClient.close();
    if (ownsStorage) storage.close();
  }
}
