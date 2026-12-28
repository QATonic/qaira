import { spawn } from 'node:child_process';
import { resolveSpawn } from '../internal/resolve-shim.js';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import {
  ulid,
  type RunRow,
  type RunStatus,
  type TestResultRow,
  type XrayCaptureLevel,
} from '@qaira/shared';
import type { AuditLogger } from '../audit/audit-logger.js';
import { attestRunResults } from '../audit/results-attestation.js';
import type { Storage } from '../storage/db.js';
import { RunsRepository } from '../storage/repositories/runs.js';
import { TestResultsRepository } from '../storage/repositories/test-results.js';
import {
  parsePlaywrightReport,
  type ParsedTestResult,
  type PlaywrightReport,
} from './playwright-report.js';
import { capturedChildEnv } from '../internal/child-env.js';
import { pageAtFailure } from './failure-context.js';

/**
 * The raw capture files of an xray run (the wrapper's HAR dir, HAR map and
 * step sidecar). Declared here, not imported, so the adapter keeps loading
 * xray lazily (see test/unit/xray/lazy-import.test.ts).
 */
type CaptureFiles = { env: Record<string, string>; harMapPath: string; stepsPath: string };

/**
 * Error class for adapter-level failures (subprocess crash, malformed
 * report). Folds into the shared QairaError hierarchy at W9-T4.
 */
export class PlaywrightAdapterError extends Error {
  readonly code: string;
  readonly workflowId?: string;
  readonly runId?: string;
  override readonly cause?: unknown;

  constructor(
    code: string,
    message: string,
    opts: { workflowId?: string; runId?: string; cause?: unknown } = {},
  ) {
    super(message);
    this.name = 'PlaywrightAdapterError';
    this.code = code;
    if (opts.workflowId !== undefined) this.workflowId = opts.workflowId;
    if (opts.runId !== undefined) this.runId = opts.runId;
    if (opts.cause !== undefined) this.cause = opts.cause;
  }
}

export interface PlaywrightAdapterDeps {
  storage: Storage;
  auditLogger: AuditLogger;
}

export interface PlaywrightAdapterOptions {
  /** Project directory where `playwright test` is invoked. */
  cwd: string;
  /** ULID of the parent workflow row (must already exist). */
  workflowId: string;
  /** Optional pre-allocated run id (otherwise generated). */
  runId?: string;
  /** Glob/file pattern passed to playwright (omit to run all tests). */
  pattern?: string;
  /**
   * Run exactly these project-relative spec files and nothing else (e.g. the
   * files a `qaira test` workflow generated). Each becomes an exact-path filter
   * (see `exactFileFilter`). Mutually exclusive with `pattern`.
   */
  files?: readonly string[];
  /**
   * Override the playwright command. Defaults to `['npx', 'playwright',
   * 'test']`. Tests substitute `['node', 'mock-script.mjs']`.
   */
  command?: readonly string[];
  /**
   * Extra args appended after the resolved command + `--reporter=json`.
   * Used by `qaira run --headed` etc. (W4-T3).
   */
  extraArgs?: readonly string[];
  /** Subprocess kill timeout (ms). Defaults to 10 minutes. */
  timeoutMs?: number;
  /** Cancel signal — SIGTERM the child when fired. */
  cancelSignal?: AbortSignal;
  /**
   * Override the directory artefacts are written to. Defaults to
   * `<cwd>/.qaira/runs/<runId>/`. Tests pin this to a tmp dir.
   */
  artifactsDir?: string;
  /**
   * Enable xray network capture for this run. When set, the adapter writes a
   * Qaira-owned wrapper Playwright config (`.qaira/xray/pw.config.mjs`) that
   * imports the user's config and adds `recordHar`, passes it via `--config`,
   * and ingests the resulting HAR into net_runs/net_requests after the run.
   * The user's own playwright.config is never modified (hard rule #10).
   * Capture failures degrade to "no capture" + a warning — they never fail the
   * underlying test run.
   */
  xray?: {
    level: XrayCaptureLevel;
    quiescenceMs?: number;
    volatileParams?: readonly string[];
    ignoreHosts?: readonly string[];
    /** JSONPath-lite rules redacted from bodies BEFORE hashing/storage (§5.4). */
    redact?: readonly string[];
    /** User's test directory so the wrapper config anchors discovery correctly. */
    testDir?: string;
  };
}

/**
 * Build a Playwright CLI filter that selects exactly one file.
 *
 * Playwright turns each positional argument into an unanchored,
 * case-insensitive RegExp tested against the absolute file path (and, on
 * Windows, its file:// URL), so a plain `tests/a.spec.ts` would also select
 * `tests/x/tests/a.spec.ts` or `tests/a.spec.tsx`. This spans the whole
 * absolute path and anchors the end with `$`, so it can only match that file.
 *
 * On Windows the adapter reaches Playwright through `cmd.exe /c npx.cmd`, so
 * the filter must avoid cmd metacharacters (`^ | & % < >` and the quoting that
 * spaces trigger). Letters, digits, `_` and `-` are kept, separators become
 * `[\\/]`, and every other character becomes `.` (any one character). The
 * result is never ambiguous in practice and always survives the shell.
 *
 * @param absolutePath Absolute path of the spec file.
 * @returns A filter made only of `[A-Za-z0-9_.\-[\]\\/$]`.
 */
export function exactFileFilter(absolutePath: string): string {
  let out = '';
  for (const ch of absolutePath) {
    if (ch === '/' || ch === '\\') out += '[\\\\/]';
    else if (/[A-Za-z0-9_-]/u.test(ch)) out += ch;
    else out += '.';
  }
  return `${out}$`;
}

/**
 * The warning for an xray run that captured no requests (live test H7: API
 * suites captured nothing and nothing said so). xray records the browser's
 * traffic through recordHar; Playwright's `request` fixture bypasses it.
 */
export function xrayNoTrafficWarning(requestCount: number, testCount: number): string | null {
  if (requestCount > 0 || testCount === 0) return null;
  return (
    'no network traffic was captured. xray records browser traffic only; tests that use ' +
    "Playwright's `request` fixture (API tests) are not captured, so there is nothing to diff."
  );
}

export interface PlaywrightAdapterResult {
  runRow: RunRow;
  testResults: TestResultRow[];
  artifactsPath: string;
  /** The parsed JSON report. Useful for downstream classify.result. */
  report: PlaywrightReport;
  /**
   * For failed tests, by test-result id: the page they were on when they
   * failed (see `pageAtFailure`). Absent when Playwright wrote none.
   */
  failurePages?: Record<string, string>;
}

/**
 * Compute the overall RunStatus from per-test counts and subprocess
 * exit signal. Order of precedence:
 *   - subprocess errored before producing a parseable report → "errored"
 *   - any failed test → "failed"
 *   - any flaky test (and zero failed)  → "flaky"
 *   - any passing test (and zero failed/flaky) but also some skipped → "mixed"
 *   - all passed                       → "passed"
 *   - all skipped (zero passed/failed) → "mixed"  (degenerate but valid)
 *
 * Per RunStatus enum in shared (storage-rows.ts).
 */
function rollupRunStatus(args: {
  errored: boolean;
  passedCount: number;
  failedCount: number;
  flakyCount: number;
  skippedCount: number;
  blockedCount: number;
}): RunStatus {
  if (args.errored) return 'errored';
  if (args.failedCount > 0) return 'failed';
  if (args.flakyCount > 0) return 'flaky';
  // Blocked tests, like skipped ones, are coverage gaps: never an all-green run.
  if (args.passedCount > 0 && args.skippedCount + args.blockedCount > 0) return 'mixed';
  if (args.passedCount > 0) return 'passed';
  return 'mixed';
}

/**
 * PlaywrightSubprocessAdapter — drives `npx playwright test` and
 * persists results. Per QAIRA_SkillPromptLibrary.md §8 (`execute.playwright`):
 * deterministic, no LLM, audit `execution.completed` on done.
 *
 * Design notes:
 *   - We use Playwright's JSON reporter via the `PLAYWRIGHT_JSON_OUTPUT_NAME`
 *     env var, which routes the report to a known path under the run
 *     directory. This avoids stdout-mixing issues.
 *   - The adapter does NOT install playwright. `qaira doctor` checks
 *     for that; we surface a helpful error if the spawn fails.
 *   - Subprocess `command` is overridable so tests inject a tiny
 *     fixture script that emits the same JSON shape — no playwright
 *     installation required for unit tests.
 */
export class PlaywrightSubprocessAdapter {
  private readonly runsRepo: RunsRepository;
  private readonly testResultsRepo: TestResultsRepository;

  constructor(private readonly deps: PlaywrightAdapterDeps) {
    this.runsRepo = new RunsRepository(deps.storage.db);
    this.testResultsRepo = new TestResultsRepository(deps.storage.db);
  }

  async run(opts: PlaywrightAdapterOptions): Promise<PlaywrightAdapterResult> {
    // The pattern is a positional argument: one that starts with `-` would be
    // read as a Playwright option (`--output=src` deletes that folder).
    if (opts.pattern !== undefined && /^\s*-/u.test(opts.pattern)) {
      throw new PlaywrightAdapterError(
        'qaira.execution.invalid_selection',
        `"${opts.pattern}" looks like an option, not a test pattern.`,
        { workflowId: opts.workflowId },
      );
    }
    if (opts.pattern !== undefined && opts.files !== undefined) {
      throw new PlaywrightAdapterError(
        'qaira.execution.invalid_selection',
        'PlaywrightSubprocessAdapter: pass either a pattern or explicit files, not both.',
        { workflowId: opts.workflowId },
      );
    }
    if (opts.files !== undefined && opts.files.length === 0) {
      // An empty list must never fall through to "run every test".
      throw new PlaywrightAdapterError(
        'qaira.execution.invalid_selection',
        'PlaywrightSubprocessAdapter: explicit file selection is empty.',
        { workflowId: opts.workflowId },
      );
    }
    const fileFilters = (opts.files ?? []).map((f) => exactFileFilter(path.resolve(opts.cwd, f)));
    const runId = opts.runId ?? ulid();
    const startedAt = new Date().toISOString();
    const startTimeMs = Date.now();

    const artifactsDir = opts.artifactsDir ?? path.join(opts.cwd, '.qaira', 'runs', runId);
    mkdirSync(artifactsDir, { recursive: true });
    const reportPath = path.join(artifactsDir, 'results.json');

    // Insert the running row up front so a crashed subprocess still
    // leaves a trail in the DB (W9 history command needs this).
    const runningRow: RunRow = {
      id: runId,
      workflowId: opts.workflowId,
      testPattern: opts.pattern ?? (opts.files !== undefined ? opts.files.join(' ') : null),
      status: 'running',
      passedCount: 0,
      failedCount: 0,
      flakyCount: 0,
      skippedCount: 0,
      durationMs: 0,
      artifactsPath: artifactsDir,
      startedAt,
      finishedAt: null,
    };
    this.runsRepo.create(runningRow);

    const command = opts.command ?? ['npx', 'playwright', 'test'];
    if (command.length === 0) {
      throw new PlaywrightAdapterError(
        'qaira.execution.invalid_command',
        'PlaywrightSubprocessAdapter: command must have at least one element.',
        { workflowId: opts.workflowId, runId },
      );
    }
    const [bin, ...baseArgs] = command;

    // xray capture (opt-in): materialize a wrapper Playwright config that adds
    // recordHar and pass it via --config. Best-effort — a setup failure logs a
    // warning and the run proceeds WITHOUT capture (never fail the test run).
    const xrayDir = path.join(opts.cwd, '.qaira', 'xray');
    const harPath = path.join(xrayDir, `${runId}.har`);
    let xrayConfigArgs: string[] = [];
    let xrayEnv: Record<string, string> = {};
    let xrayActive = false;
    let xrayCleanupPath: string | null = null;
    let xrayStepsPath: string | null = null;
    let xrayHarMapPath: string | null = null;
    let xrayWrapper: CaptureFiles | null = null;
    // The Playwright `--reporter` value. The built-in json reporter omits per-
    // step timings, so when xray is on we add a second reporter that emits step
    // windows (it captures no network — that's recordHar's job).
    let reporterArg = '--reporter=json';
    if (opts.xray !== undefined) {
      try {
        const { materializeWrapperConfig } = await import('../xray/index.js');
        const wrapper = materializeWrapperConfig({
          cwd: opts.cwd,
          xrayDir,
          harPath,
          level: opts.xray.level,
          ...(opts.xray.testDir !== undefined ? { testDir: opts.xray.testDir } : {}),
        });
        xrayConfigArgs = [`--config=${wrapper.configPath}`];
        xrayEnv = wrapper.env;
        xrayCleanupPath = wrapper.cleanupPath;
        xrayStepsPath = wrapper.stepsPath;
        xrayHarMapPath = wrapper.harMapPath;
        xrayWrapper = wrapper;
        reporterArg = `--reporter=json,${wrapper.stepReporterPath}`;
        xrayActive = true;
      } catch (err) {
        process.stderr.write(
          `[qaira xray] capture disabled for this run: ${(err as Error).message}\n`,
        );
      }
    }

    const args = [
      ...baseArgs,
      ...xrayConfigArgs,
      reporterArg,
      ...(opts.pattern !== undefined ? [opts.pattern] : []),
      ...fileFilters,
      ...(opts.extraArgs ?? []),
    ];

    const env = capturedChildEnv({
      ...xrayEnv,
      PLAYWRIGHT_JSON_OUTPUT_NAME: reportPath,
    });

    const subprocessResult = await this.spawnPlaywright(bin!, args, opts.cwd, env, {
      ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts.cancelSignal !== undefined ? { cancelSignal: opts.cancelSignal } : {}),
    });

    // The temporary xray wrapper config (written to the project root so relative
    // paths resolve) has done its job — Playwright has read it and produced the
    // HAR. Remove it immediately so it never lingers in the user's project.
    if (xrayCleanupPath !== null) {
      try {
        rmSync(xrayCleanupPath, { force: true });
      } catch {
        /* a leftover temp config is harmless; never fail the run over cleanup */
      }
    }

    // Parse the report. Playwright's reporter writes to the env-var
    // path; if that path is missing the run errored before producing
    // any output (e.g. playwright not installed, syntax error in
    // playwright.config). Fall back to stdout in case the user's
    // config overrides the JSON path. If both fail, mark errored.
    let report: PlaywrightReport;
    let parseFailedReason: string | null = null;
    try {
      if (existsSync(reportPath)) {
        report = JSON.parse(readFileSync(reportPath, 'utf-8')) as PlaywrightReport;
      } else if (subprocessResult.stdout.trim().length > 0) {
        report = JSON.parse(subprocessResult.stdout) as PlaywrightReport;
      } else {
        report = {};
        parseFailedReason = `report file not produced at ${reportPath} and stdout was empty`;
      }
    } catch (err) {
      report = {};
      parseFailedReason = `report parse failed: ${(err as Error).message}`;
    }

    const { results, summary } = parsePlaywrightReport(report);

    // Runner-level failures (a throwing globalSetup/globalTeardown, a worker
    // crash, failOnFlakyTests…) make Playwright exit non-zero, or report a
    // top-level error, even though every test body passed. Such a run did not
    // pass (Qaira-002): it is errored unless a test already failed.
    const runnerErrors = (report.errors ?? [])
      .map((e) => e.message)
      .filter((m): m is string => m !== undefined && m.length > 0);
    // A declared blocker is a failing test to Playwright, so it exits 1; then
    // only a top-level error says the runner itself failed.
    const runnerFailed =
      summary.failedCount === 0 &&
      ((subprocessResult.exitCode !== 0 && summary.blockedCount === 0) || runnerErrors.length > 0);
    const errored =
      parseFailedReason !== null ||
      (subprocessResult.exitCode !== 0 && results.length === 0) ||
      runnerFailed;
    // Why Playwright ran nothing ("No tests found", a config error…), so the
    // CLI can say so instead of ending silently (live test).
    const errorReason = errored
      ? (parseFailedReason ??
        report.errors?.map((e) => e.message).find((m) => m !== undefined && m.length > 0) ??
        subprocessResult.stderr
          .split(/\r?\n/u)
          .map((l) => l.trim())
          .filter((l) => l.length > 0)
          .at(-1) ??
        (results.length > 0
          ? `Playwright exited ${subprocessResult.exitCode} although no test failed`
          : `Playwright exited ${subprocessResult.exitCode} without running any test`))
      : null;

    const finalStatus = rollupRunStatus({
      errored,
      passedCount: summary.passedCount,
      failedCount: summary.failedCount,
      flakyCount: summary.flakyCount,
      skippedCount: summary.skippedCount,
      blockedCount: summary.blockedCount,
    });
    const durationMs = summary.durationMs > 0 ? summary.durationMs : Date.now() - startTimeMs;
    const finishedAt = new Date().toISOString();

    this.runsRepo.update(runId, {
      status: finalStatus,
      passedCount: summary.passedCount,
      failedCount: summary.failedCount,
      flakyCount: summary.flakyCount,
      skippedCount: summary.skippedCount,
      durationMs,
      finishedAt,
    });

    const testResults: TestResultRow[] = results.map((r) => this.persistResult(runId, r));
    const failurePages: Record<string, string> = {};
    results.forEach((r, i) => {
      if (r.status !== 'failed') return;
      const page = pageAtFailure(r.attachments ?? []);
      if (page !== null) failurePages[testResults[i]!.id] = page;
    });

    this.deps.auditLogger.append({
      workflowId: opts.workflowId,
      phase: 'EXECUTION',
      skillId: 'execute.playwright',
      event: 'execution.completed',
      payload: {
        runId,
        status: finalStatus,
        passedCount: summary.passedCount,
        failedCount: summary.failedCount,
        flakyCount: summary.flakyCount,
        skippedCount: summary.skippedCount,
        durationMs,
        artifactsPath: artifactsDir,
        exitCode: subprocessResult.exitCode,
        ...(parseFailedReason !== null ? { parseFailedReason } : {}),
        ...(errorReason !== null ? { errorReason: stripVTControlCharacters(errorReason) } : {}),
      },
      actor: 'system',
    });
    // Bring the stored run + results under the hash chain (defect 1).
    attestRunResults({
      db: this.deps.storage.db,
      auditLogger: this.deps.auditLogger,
      workflowId: opts.workflowId,
      runId,
      reason: 'execution.completed',
    });

    // xray ingest (best-effort): turn the run's HAR + report into net_runs /
    // net_requests. A capture/ingest failure must NEVER fail the test run, so
    // it's caught and surfaced as a warning only.
    if (xrayActive && opts.xray !== undefined) {
      try {
        const { CaptureSession } = await import('../xray/index.js');
        const session = new CaptureSession({
          db: this.deps.storage.db,
          auditLogger: this.deps.auditLogger,
        });
        const ingested = session.ingest({
          workflowId: opts.workflowId,
          harPath,
          reportPath,
          browser: 'chromium',
          level: opts.xray.level,
          startedAt,
          ...(xrayStepsPath !== null ? { stepsPath: xrayStepsPath } : {}),
          ...(xrayHarMapPath !== null ? { harMapPath: xrayHarMapPath } : {}),
          ...(opts.xray.quiescenceMs !== undefined ? { quiescenceMs: opts.xray.quiescenceMs } : {}),
          ...(opts.xray.volatileParams !== undefined
            ? { volatileParams: opts.xray.volatileParams }
            : {}),
          ...(opts.xray.redact !== undefined ? { redact: opts.xray.redact } : {}),
        });
        const warning = xrayNoTrafficWarning(ingested.requestCount, testResults.length);
        if (warning !== null) process.stderr.write(`[qaira xray] ${warning}\n`);
      } catch (err) {
        process.stderr.write(
          `[qaira xray] capture ingest failed (run still recorded): ${(err as Error).message}\n`,
        );
      } finally {
        // Only the redacted rows are kept: the raw HARs (complete bodies and
        // cookies) and the step sidecar (typed values) are deleted, ingested
        // or not (spec §5.4; the redaction corpus).
        if (xrayWrapper !== null) {
          try {
            const { discardCaptureFiles } = await import('../xray/index.js');
            discardCaptureFiles(xrayWrapper, harPath);
          } catch (err) {
            process.stderr.write(
              `[qaira xray] could not delete raw capture files: ${(err as Error).message}\n`,
            );
          }
        }
      }
    }

    const finalRow = this.runsRepo.findById(runId);
    if (!finalRow) {
      throw new PlaywrightAdapterError(
        'qaira.execution.run_row_missing',
        `Run ${runId} disappeared after persist — DB integrity error.`,
        { workflowId: opts.workflowId, runId },
      );
    }
    return {
      runRow: finalRow,
      testResults,
      artifactsPath: artifactsDir,
      report,
      ...(Object.keys(failurePages).length > 0 ? { failurePages } : {}),
    };
  }

  private persistResult(runId: string, parsed: ParsedTestResult): TestResultRow {
    return this.testResultsRepo.create({
      id: ulid(),
      runId,
      testName: parsed.name,
      testFile: parsed.file,
      status: parsed.status,
      durationMs: parsed.durationMs,
      errorMessage: parsed.errorMessage,
      // The parser already extracts the stack; persist it so classify.result
      // can use stack-trace cues (previously dropped here).
      errorStack: parsed.errorStack ?? null,
      classification: null,
    });
  }

  private spawnPlaywright(
    bin: string,
    args: readonly string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    opts: { timeoutMs?: number; cancelSignal?: AbortSignal },
  ): Promise<{ exitCode: number; stdout: string; stderr: string; signalled: boolean }> {
    return new Promise((resolve, reject) => {
      const timeoutMs = opts.timeoutMs ?? 10 * 60 * 1000;
      // resolveSpawn turns a bare 'npx' on Windows into the absolute
      // npx.cmd path wrapped in `cmd.exe /c`, so we never need
      // shell:true (and never trip DEP0190). POSIX is unchanged.
      const r = resolveSpawn(bin, [...args]);
      const child = spawn(r.bin, [...r.args], {
        cwd,
        env,
        shell: false,
        windowsVerbatimArguments: r.windowsVerbatimArguments,
      });
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let signalled = false;

      const timeout = setTimeout(() => {
        signalled = true;
        try {
          child.kill('SIGTERM');
        } catch {
          /* swallow secondary kill error */
        }
      }, timeoutMs);
      timeout.unref?.();

      const onAbort = (): void => {
        signalled = true;
        try {
          child.kill('SIGTERM');
        } catch {
          /* same */
        }
      };
      if (opts.cancelSignal?.aborted) {
        onAbort();
      } else {
        opts.cancelSignal?.addEventListener('abort', onAbort, { once: true });
      }

      child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
      child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

      child.on('error', (err) => {
        clearTimeout(timeout);
        opts.cancelSignal?.removeEventListener('abort', onAbort);
        reject(
          new PlaywrightAdapterError(
            'qaira.execution.spawn_failed',
            `Failed to spawn ${bin}: ${err.message}. Is Playwright installed? Try \`qaira doctor\`.`,
            { cause: err },
          ),
        );
      });

      child.on('close', (code) => {
        clearTimeout(timeout);
        opts.cancelSignal?.removeEventListener('abort', onAbort);
        resolve({
          exitCode: typeof code === 'number' ? code : signalled ? 124 : -1,
          stdout: Buffer.concat(stdoutChunks).toString('utf-8'),
          stderr: Buffer.concat(stderrChunks).toString('utf-8'),
          signalled,
        });
      });
    });
  }
}
