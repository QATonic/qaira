import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  AuditLogger,
  checkStorageState,
  createGeneratedTestPreparer,
  generatedSpecFiles,
  failureReasonCode,
  generationErrorCode,
  inspectProjectFixtures,
  inspectProjectHelpers,
  summarizeGeneratedRun,
  type GeneratedFileSummary,
  loadProjectMemory,
  OpenApiParseError,
  Orchestrator,
  parseOpenApi,
  type OrchestratorEvent,
  type LlmClientLike,
  type McpClient,
  type ParseOpenApiResult,
  type ProjectMemory,
  Storage,
  type PlaywrightSubprocessAdapter,
} from '@qaira/runtime';
import { type Mode } from '@qaira/shared';
import { API_SPEC_TRUNCATE, skills } from '@qaira/skills';
import { ExitCode } from '../exit-codes.js';
import { loadCommandConfigResolution, type ConfigSelection } from '../config-loader.js';
import { defectMcpClient, defectTargetArgs } from '../defect-filing.js';
import { getQairaVersion } from '../version.js';
import {
  API_KEY_MISSING,
  isLlmFailure,
  keyRejectedError,
  llmKeyCheck,
  resolveLlmClient,
  capFromConfig,
} from '../llm.js';
import { buildRunSummary, renderRunSummary } from './run-summary.js';

export interface TestCommandOptions {
  /** Test/embedding execution seam; production uses the Playwright subprocess adapter. */
  executionAdapter?: PlaywrightSubprocessAdapter;
  /** Project directory (defaults to cwd). */
  cwd?: string;
  /**
   * Replace existing files the generated suite would collide with
   * (`--force`). Without it, an existing file is never overwritten and the
   * workflow stops with a conflict naming the file.
   */
  force?: boolean;
  /** Free-text description (web) or path-to-OpenAPI (api). */
  description: string;
  /** "web" (default) or "api". */
  testType?: 'web' | 'api';
  /**
   * Path to an OpenAPI 3.x spec (YAML or JSON). Required when
   * testType="api" unless `description` itself is a path to such a
   * spec — runTest will auto-detect that case and use it.
   */
  apiSpec?: string;
  /**
   * Override `app.baseUrl` from `.qaira/config.yaml` for this run.
   * Useful for one-off runs against a different environment without
   * permanently changing config.
   */
  baseUrl?: string;
  /**
   * F4: design scope. Constrains how broadly design.{web,api}
   * extrapolates from the feature description.
   *   - 'minimal':    ~3 scenarios per requirement
   *   - 'standard':   ~6-10 scenarios (default)
   *   - 'exhaustive': ~15-25 scenarios, every formal technique
   */
  scope?: 'minimal' | 'standard' | 'exhaustive';
  /** Execute the generated tests immediately after writing them
   * (advances the FSM from ready_to_run → running → classifying). */
  run?: boolean;
  /** Override the default test directory ("tests"). */
  out?: string;
  /**
   * Skip 0.5 DOM grounding — don't capture the live page before writing.
   * Grounding (on by default for web) makes write.web generate locators
   * against the real page; disable it for offline/no-server generation.
   */
  noGround?: boolean;
  /** Override auto-detected feature name. */
  featureName?: string;
  /**
   * Resume an interrupted workflow by id (crashed / timed-out / blocked-
   * then-resolved) instead of starting a fresh one. The orchestrator
   * rebuilds prior from the audit log and continues from the stored
   * state — the original description/mode/args are reused, so the
   * positional description is ignored on resume.
   */
  workflowId?: string;
  /** Override mode (defaults to config or LITE). */
  mode?: Mode;
  /**
   * When true, gate handlers run in non-interactive mode — the gate
   * engine consults `gates.autoExpireOnTimeout` (from config) to
   * decide auto_approve / auto_reject / abort instead of waiting
   * for the Ink TUI. Required for CI runs.
   */
  nonInteractive?: boolean;
  /**
   * `--yes`: auto-approve any blocking gate for this run. Forces
   * non-interactive + autoExpireOnTimeout='auto_approve', so a
   * HIGH-risk flow (e.g. auth) doesn't dead-end at exit 2 waiting for
   * `qaira review`. Equivalent to --non-interactive plus setting
   * gates.autoExpireOnTimeout=auto_approve in config.
   */
  yes?: boolean;
  /** NDJSON output mode. */
  json?: boolean;
  /** Quiet mode (only errors to stderr). */
  quiet?: boolean;
  /** Inject the MCP client a GitHub/Jira `defects.target` files through with `--run` (tests). */
  mcpClient?: McpClient;
  /** No-color flag. */
  noColor?: boolean;
  /**
   * Inject the LLM client (for tests). Defaults to a real LlmClient
   * built from ANTHROPIC_API_KEY in the environment.
   */
  llm?: LlmClientLike;
  /**
   * Inject a Storage instance (for tests). When omitted, opens
   * `<cwd>/.qaira/workflows.db` and applies migrations.
   */
  storage?: Storage;
  /**
   * Cancel signal — wired up to the workflow so SIGINT propagates.
   */
  cancelSignal?: AbortSignal;
  /** Shared layered-configuration selectors supplied by the CLI. */
  configSelection?: ConfigSelection;
}

export interface TestCommandResult {
  exitCode: ExitCode;
  workflowId?: string;
  /** Files written to disk (relative paths). */
  filesWritten?: string[];
  /** Stream of orchestrator events captured (useful for tests). */
  events?: OrchestratorEvent[];
  /**
   * Present only when `--run` executed the generated specs. Drives the
   * exit code (a failed run must NOT exit 0) and the printed summary.
   */
  runSummary?: {
    runStatus: string;
    passedCount: number;
    failedCount: number;
    flakyCount: number;
    skippedCount: number;
    /** Outcome counts per generated spec file — the only files `--run` executes. */
    files: GeneratedFileSummary[];
    /** Results from specs this workflow did not generate; always 0 unless selection regressed. */
    otherResults: number;
  };
  error?: { code: string; message: string; requestId?: string };
}

/**
 * Pull QAIRA.md "Risk Hotspots" section bullets. Memory parser exposes
 * raw section content; we slice the bullet list out for risk.score.
 */
/**
 * Pick the ordinary install verb for the user's package manager. We
 * already detect lockfiles in detect.ts but loadConfig doesn't include
 * that signal — so re-detect here against the project root. Falls back
 * to npm install which works against any lockfile combination.
 */
function detectInstallCommand(cwd: string): string {
  if (existsSync(path.join(cwd, 'pnpm-lock.yaml'))) return 'pnpm add -D';
  if (existsSync(path.join(cwd, 'bun.lockb'))) return 'bun add -d';
  if (existsSync(path.join(cwd, 'yarn.lock'))) return 'yarn add -D';
  return 'npm install --save-dev';
}

/**
 * Of the importsRequired the writing skill declared, pick the ones
 * NOT already in package.json (deps + devDeps). Built-in node modules
 * and runtime-globals are filtered out so the install hint stays
 * accurate. Returns [] on any read error — better silent than spammy.
 */
function filterUninstalledDeps(cwd: string, imports: readonly string[]): string[] {
  if (imports.length === 0) return [];
  const pkgPath = path.join(cwd, 'package.json');
  if (!existsSync(pkgPath)) return [];
  let installed: Set<string>;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
      peerDependencies?: Record<string, string>;
    };
    installed = new Set([
      ...Object.keys(pkg.dependencies ?? {}),
      ...Object.keys(pkg.devDependencies ?? {}),
      ...Object.keys(pkg.peerDependencies ?? {}),
    ]);
  } catch {
    return [];
  }
  // Strip subpath imports ("@scope/pkg/sub" → "@scope/pkg") and skip
  // built-ins / node: prefixes.
  const seen = new Set<string>();
  const missing: string[] = [];
  for (const raw of imports) {
    const id = raw.startsWith('node:')
      ? null
      : raw.startsWith('@')
        ? raw.split('/').slice(0, 2).join('/')
        : (raw.split('/')[0] ?? raw);
    if (id === null || id.length === 0) continue;
    // Built-in modules live without a package; rough check.
    if (!id.startsWith('@') && !id.includes('-') && id.length < 6 && !installed.has(id)) {
      // Could be a builtin like "fs" / "path" / "url"; let it through
      // only if it really looks like a package (has dash or dot).
      continue;
    }
    if (installed.has(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    missing.push(id);
  }
  return missing;
}

function riskHotspotsFromMemory(mem: ProjectMemory | null): string[] {
  if (!mem) return [];
  // ProjectMemory.sections is a Map keyed by section heading text (no
  // "## " prefix). Find the Risk Hotspots heading regardless of case.
  let body: string | null = null;
  for (const [heading, content] of mem.sections.entries()) {
    if (/risk\s*hotspots/i.test(heading)) {
      body = content;
      break;
    }
  }
  if (body === null) return [];
  return body
    .split('\n')
    .map((line: string) => line.trim())
    .filter((line: string) => line.startsWith('- '))
    .map((line: string) => line.slice(2).trim())
    .filter((s: string) => s.length > 0);
}

/**
 * Glyph table per QAIRA_CLICommands.md §"Streaming output convention".
 * We render UTF-8 glyphs unconditionally — the doc spec doesn't gate on
 * --no-color and Windows Terminal renders them fine. --no-color only
 * suppresses ANSI colour codes (none in v0.1's output yet).
 */
const GLYPH = {
  running: '⚙',
  ok: '✓',
  failed: '✗',
  blocked: '⏸',
  warn: '⚠',
} as const;

/** What the validation reports printed so far said. */
export type ShownValidation = { status?: string; diagnostics: Set<string> };

/**
 * Whether a validation report says something not printed yet. With `--run`
 * the files are validated again before execution, and that second report
 * (which omits generation-only warnings) printed a second "passed" line (live
 * tests). A report is new when its status changed or it has a new diagnostic.
 * Records what it reports as shown.
 *
 * @param report The validation report.
 * @param shown State shared across one command's events.
 */
export function validationReportIsNew(
  report: {
    status: string;
    diagnostics: ReadonlyArray<{
      code: string;
      file?: string | undefined;
      line?: number | undefined;
      message: string;
    }>;
  },
  shown: ShownValidation,
): boolean {
  const keys = report.diagnostics.map(
    (d) => `${d.code}|${d.file ?? ''}|${d.line ?? ''}|${d.message}`,
  );
  const isNew = report.status !== shown.status || keys.some((k) => !shown.diagnostics.has(k));
  shown.status = report.status;
  for (const k of keys) shown.diagnostics.add(k);
  return isNew;
}

/**
 * One human-readable progress line for an orchestrator event, or null.
 * Shared with `qaira review`, which resumes workflows too.
 */
export function renderTextLine(event: OrchestratorEvent): string | null {
  switch (event.kind) {
    case 'generation_validated':
      return (
        `▸ generation.validation ${event.report.status === 'passed' ? GLYPH.ok : GLYPH.failed} ${event.report.status}\n` +
        event.report.diagnostics
          .map(
            (item) =>
              `  ${item.severity}: ${item.file ?? ''}${item.line ? `:${item.line}:${item.column}` : ''} ${item.code}: ${item.message}\n`,
          )
          .join('')
      );
    case 'workflow_started':
      return `workflow: ${event.workflowId}\n`;
    case 'skill_completed': {
      const seconds = (event.durationMs / 1000).toFixed(1);
      // The adjusted confidence gates use, not the model's self-report (they
      // differed, 0.55 shown vs 0.11 recorded, live test).
      const conf = event.confidence ?? readConfidence(event.output);
      const confSuffix = conf !== null ? ` (confidence ${conf.toFixed(2)})` : '';
      let line = `▸ ${event.skillId.padEnd(22)} ${GLYPH.ok} ${seconds}s${confSuffix}\n`;
      // 0.5 DOM-grounding: advisory locator warnings from the writing
      // handler. Surfaced inline under the skill line.
      if (Array.isArray(event.warnings) && event.warnings.length > 0) {
        line += `  ${GLYPH.warn} ${event.warnings.join('\n  ')}\n`;
      }
      return line;
    }
    case 'gate_evaluated':
      // Say why a gate let the workflow through (V6-04).
      if (event.decision === 'pass')
        return `▸ gate.${event.gateType.padEnd(16)} ${GLYPH.ok} passed${event.reason !== undefined ? ` (${event.reason})` : ''}\n`;
      if (event.decision === 'rejected') {
        return `▸ gate.${event.gateType.padEnd(16)} ${GLYPH.failed} rejected\n`;
      }
      return `▸ gate.${event.gateType.padEnd(16)} ${GLYPH.blocked} blocked — run \`qaira review\`\n`;
    case 'workflow_finished': {
      if (event.status === 'succeeded') return `\nDone. (${event.finalState})\n`;
      // The reason is printed once, as the command's error (defect 9a).
      if (event.status === 'failed') return `\n${GLYPH.failed} Workflow failed\n`;
      if (event.status === 'cancelled') return `\n${GLYPH.blocked} Workflow cancelled\n`;
      if (event.status === 'blocked')
        return (
          `\n${GLYPH.blocked} Blocked: ${event.blockedReason ?? 'gate'}\n` +
          `  Approve with \`qaira review\`, or re-run with \`--yes\` to auto-approve gates.\n`
        );
      return null;
    }
    default:
      return null; // state_changed not surfaced in textual output
  }
}

function readConfidence(output: unknown): number | null {
  if (!output || typeof output !== 'object') return null;
  const c = (output as Record<string, unknown>)['selfReportedConfidence'];
  return typeof c === 'number' ? c : null;
}

/**
 * Map a workflow's terminal status to a CLI exit code per
 * QAIRA_CLICommands.md §2.
 */
export function exitCodeForStatus(
  status: 'running' | 'blocked' | 'succeeded' | 'failed' | 'cancelled',
  reason: string | null,
  runSummary?: TestCommandResult['runSummary'],
): ExitCode {
  switch (status) {
    case 'succeeded':
      // If `--run` executed the specs, the test OUTCOME governs the exit
      // code — a workflow that "succeeded" at generating + running but
      // whose tests FAILED must exit 7 (CI-gateable), not 0. A run that is
      // all-passed / flaky-recovered / passed-with-skips is still green.
      if (runSummary !== undefined) {
        if (runSummary.runStatus === 'errored') return ExitCode.TOOL_ERROR;
        if (runSummary.failedCount > 0 || runSummary.runStatus === 'failed') {
          return ExitCode.TESTS_FAILED;
        }
      }
      return ExitCode.SUCCESS;
    case 'blocked':
      return ExitCode.GATE_BLOCKED;
    case 'cancelled':
      return ExitCode.CANCELLED;
    case 'failed':
      if (generationErrorCode(reason)) return ExitCode.USER_ERROR;
      // A rejected gate is a user decision, not a Qaira bug (live test).
      if (failureReasonCode(reason) === 'qaira.orchestrator.gate_rejected') {
        return ExitCode.USER_ERROR;
      }
      // Cost cap is a user-resolvable condition (raise the cap in config),
      // not a Qaira bug — map it to USER_ERROR, not INTERNAL.
      if (reason && /cost[_ ]?cap/i.test(reason)) return ExitCode.USER_ERROR;
      // Crude heuristic: anything mentioning rate-limit / API key / LLM
      // is a 4 (LLM error); everything else is a 5 (internal). The full
      // taxonomy lands in W9-T4.
      if (reason && /rate.?limit|api[_-]?key|anthropic/i.test(reason)) return ExitCode.LLM_ERROR;
      if (isLlmFailure(reason)) return ExitCode.LLM_ERROR;
      return ExitCode.INTERNAL;
    default:
      return ExitCode.INTERNAL;
  }
}

export async function runTest(opts: TestCommandOptions): Promise<TestCommandResult> {
  const cwd = path.resolve(opts.cwd ?? process.cwd());

  if (!opts.description || opts.description.trim().length === 0) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.test.no_description',
        message: 'must provide a feature description (in quotes).',
      },
    };
  }
  // requirements.intake needs at least 3 characters; checked here so a short
  // description is a usage error, not a failed workflow (exit 5, live test).
  if (opts.description.trim().length < 3) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.test.description_too_short',
        message: 'describe the feature in at least 3 characters, e.g. "user can sign in".',
      },
    };
  }

  const qairaDir = path.join(cwd, '.qaira');
  if (!existsSync(qairaDir) && opts.storage === undefined) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.test.not_initialized',
        message: `${cwd} is not a Qaira project — run \`qaira init\` first.`,
      },
    };
  }

  const loadedConfig = loadCommandConfigResolution(cwd, opts.configSelection);
  const config = loadedConfig.config;
  if (config === undefined) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.test.config_invalid',
        message: 'configuration could not be resolved; run `qaira config validate`.',
      },
    };
  }
  // Generation is all model work: stop before creating a workflow (defect 4).
  const keyCheck = llmKeyCheck(opts.llm, config.llm);
  if (!keyCheck.ok) {
    return {
      exitCode: ExitCode.LLM_ERROR,
      error: { code: API_KEY_MISSING, message: keyCheck.message },
    };
  }
  const memory = loadProjectMemory(cwd);

  // Build args object — the orchestrator's state-handlers consume these
  // when constructing skill inputs. CLI flags > config > defaults.
  const testType: 'web' | 'api' = opts.testType ?? 'web';
  // For API workflows, default the test directory to "tests/api" so
  // the generated specs don't clobber the UI specs folder. Overridable
  // via --out / config.paths.testDir.
  const defaultTestDir = testType === 'api' ? 'tests/api' : 'tests';
  // `qaira init` persists the generic schema default (`tests`) in every project.
  // Preserve the API command's established `tests/api` default unless a layer
  // supplies a genuinely different directory; `--out tests` remains available
  // when the generic directory is intentional for one run.
  const configuredTestDir = config.testing.testDir === 'tests' ? undefined : config.testing.testDir;
  const testDir = opts.out ?? configuredTestDir ?? defaultTestDir;

  // OpenAPI pre-step: when testType="api" we parse the spec NOW (not
  // inside the orchestrator) so a malformed file fails fast with a
  // user-readable diagnostic before we open the workflow row. Two
  // input forms are accepted:
  //   1. --api-spec <path> — explicit
  //   2. description IS a path to an existing .yaml/.yml/.json — auto
  // The doc spec quotes "qaira test --type=api petstore.yaml" — the
  // bare-positional form falls under (2). When neither path resolves
  // we surface qaira.test.api_spec_required.
  let parsedSpec: ParseOpenApiResult | null = null;
  let resolvedSpecPath: string | null = null;
  let descriptionForIntake = opts.description;
  if (testType === 'api') {
    const candidates: string[] = [];
    if (opts.apiSpec !== undefined && opts.apiSpec.trim().length > 0) {
      candidates.push(
        path.isAbsolute(opts.apiSpec) ? opts.apiSpec : path.resolve(cwd, opts.apiSpec),
      );
    }
    // Auto-detect: if description ends with a known spec extension and
    // resolves to an existing file, treat it as the spec path.
    if (/\.(ya?ml|json)$/i.test(opts.description.trim())) {
      const guess = path.isAbsolute(opts.description)
        ? opts.description.trim()
        : path.resolve(cwd, opts.description.trim());
      candidates.push(guess);
    }
    const found = candidates.find((c) => existsSync(c)) ?? null;
    if (found === null) {
      return {
        exitCode: ExitCode.USER_ERROR,
        error: {
          code: 'qaira.test.api_spec_required',
          message:
            'testType="api" requires an OpenAPI spec — pass `--api-spec <path>` or use the spec path as the description (`qaira test --type=api petstore.yaml`).',
        },
      };
    }
    try {
      parsedSpec = parseOpenApi(found);
      resolvedSpecPath = found;
    } catch (err) {
      const code = err instanceof OpenApiParseError ? err.code : 'qaira.test.api_spec_parse_failed';
      return {
        exitCode: ExitCode.USER_ERROR,
        error: { code, message: (err as Error).message },
      };
    }
    // Build a humane intake description from the spec when the user
    // passed only the path. requirements.intake's input requires
    // `description.length >= 3`, and a generic stub gives Sonnet
    // enough context to detect requirements from the endpoint list.
    const isPathDescription = candidates.includes(
      path.isAbsolute(opts.description) ? opts.description : path.resolve(cwd, opts.description),
    );
    if (isPathDescription || opts.description.trim().length < 3) {
      const epSummary = parsedSpec.endpoints
        .slice(0, 8)
        .map((e) => `${e.method} ${e.path}${e.summary ? ` — ${e.summary}` : ''}`)
        .join('\n');
      descriptionForIntake = `API tests for ${parsedSpec.title || 'OpenAPI service'} (${parsedSpec.endpoints.length} endpoint${parsedSpec.endpoints.length === 1 ? '' : 's'}).\n\nEndpoints:\n${epSummary}`;
    }
  }

  // `qaira init` writes these under `testing:`; read that first, then the
  // legacy `test:` key, then fall back to the documented defaults.
  const testCfg = config.testing;
  const args: Record<string, unknown> = {
    generationVersion: getQairaVersion(),
    description: descriptionForIntake,
    testType,
    run: opts.run === true,
    // Thread the resolved cwd so `--run` executes Playwright in the right
    // directory (the running handler defaults to process.cwd() otherwise).
    cwd,
    testDir,
    // Read from the canonical `testing:` block (with `test:` legacy
    // fallback) rather than only the legacy block.
    domainSensitivity: testCfg.domainSensitivity,
    pomMode: testCfg?.pomMode ?? 'auto',
    locatorPreference: testCfg?.locatorPreference ?? ['data-testid', 'role', 'text'],
    // The attribute Playwright's getByTestId() resolves against. Threaded
    // into write.web so it can emit a `test.use({ testIdAttribute })` when
    // the app uses something other than the `data-testid` default.
    testIdAttribute: testCfg?.testIdAttribute ?? 'data-testid',
    riskHotspots: riskHotspotsFromMemory(memory),
    knownSelectors: [] as string[],
  };
  // 0.5 DOM grounding: capture the live page before writing so write.web
  // generates locators against the real DOM. On by default; the CLI
  // `--no-ground` flag or `testing.groundLocators: false` disables it.
  // Only meaningful for web (API tests have no page to capture).
  if (testType === 'web') {
    const groundEnabled = opts.noGround === true ? false : (testCfg?.groundLocators ?? true);
    if (!groundEnabled) args['noGround'] = true;
    args['groundCaptureTimeoutMs'] = testCfg?.groundCaptureTimeoutMs ?? 60000;
    args['groundMaxPages'] = testCfg?.groundMaxPages ?? 5;
    // Check the storage state now, so a wrong path is a usage error before
    // any model call rather than a silently unsigned capture.
    if (groundEnabled && testCfg?.groundStorageState !== undefined) {
      const state = checkStorageState({ cwd, storageState: testCfg.groundStorageState });
      if (!state.ok) {
        return {
          exitCode: ExitCode.USER_ERROR,
          error: { code: state.code, message: state.message },
        };
      }
      args['groundStorageState'] = state.path;
    }
  }
  if (testType === 'api' && parsedSpec !== null) {
    args['apiContext'] = {
      baseUrl: parsedSpec.baseUrl,
      authScheme: parsedSpec.authScheme,
      endpoints: parsedSpec.endpoints,
    };
    if (resolvedSpecPath !== null) {
      // requirements.intake reads the first 4 KB of the spec text into its
      // prompt, beside the parsed endpoint list. Store only that: args are
      // persisted with the workflow (a 300 KB spec was, OpenAI live run).
      try {
        args['apiSpec'] = readFileSync(resolvedSpecPath, 'utf-8').slice(0, API_SPEC_TRUNCATE);
      } catch {
        /* non-fatal — apiContext alone is enough for design.api */
      }
    }
  }
  // CLI --base-url overrides config app.baseUrl for this run only.
  if (opts.baseUrl !== undefined) args['baseUrl'] = opts.baseUrl;
  else if (config.app?.baseUrl !== undefined) args['baseUrl'] = config.app.baseUrl;
  // F4: thread the --scope flag into workflow.args so the design
  // state-handler can pick it up. Skip when undefined so design.*
  // skills fall back to their schema default ('standard').
  if (opts.scope !== undefined) args['scope'] = opts.scope;
  if (opts.featureName !== undefined) args['featureName'] = opts.featureName;
  // The project's fixtures module: read its fixtures now, so a wrong path is a
  // usage error before any model call, and the writer knows what it offers.
  if (testCfg.fixtures !== undefined) {
    const inspected = await inspectProjectFixtures({ cwd, fixtures: testCfg.fixtures });
    if (!inspected.ok) {
      return {
        exitCode: ExitCode.USER_ERROR,
        error: { code: inspected.code, message: inspected.message },
      };
    }
    args['fixtures'] = testCfg.fixtures;
    args['projectFixtures'] = inspected.fixtures;
  }
  // The project's helper modules, read the same way: generated tests may
  // import them, and write.web is shown their exports to reuse.
  if (testCfg.helpers !== undefined && testCfg.helpers.length > 0) {
    const inspected = await inspectProjectHelpers({ cwd, helpers: testCfg.helpers });
    if (!inspected.ok) {
      return {
        exitCode: ExitCode.USER_ERROR,
        error: { code: inspected.code, message: inspected.message },
      };
    }
    args['helpers'] = testCfg.helpers;
    args['projectHelpers'] = inspected.helpers;
  }

  // Resolve mode. CLI flag > config > LITE (per B4).
  const mode: Mode = opts.mode ?? config.mode;

  // Open storage. Tests pass an in-memory Storage directly.
  const ownsStorage = opts.storage === undefined;
  const storage =
    opts.storage ?? Storage.open(path.join(qairaDir, 'workflows.db'), { skipMigrations: false });

  const auditLogger = new AuditLogger(storage.db);
  const llm = resolveLlmClient(opts.llm, config.llm);
  // Build the gate-engine config from CLI flag + config file. The
  // gate handler reads this; without it, --non-interactive runs sit
  // at the design_gate forever waiting for an Ink TUI that never opens.
  const gateConfig: NonNullable<ConstructorParameters<typeof Orchestrator>[0]['gateConfig']> = {};
  if (opts.nonInteractive === true) gateConfig.nonInteractive = true;
  if (config.gates.autoExpireOnTimeout !== undefined) {
    gateConfig.autoExpireOnTimeout = config.gates.autoExpireOnTimeout;
  }
  // --yes: force non-interactive auto-approve for this run, overriding
  // config. Lets a HIGH-risk flow (auth) proceed in one step instead of
  // dead-ending at exit 2 waiting for `qaira review`.
  if (opts.yes === true) {
    gateConfig.nonInteractive = true;
    gateConfig.autoExpireOnTimeout = 'auto_approve';
    gateConfig.approvedBy = '--yes';
  }
  // F3 follow-up: read llm cost caps from config and pass to the
  // orchestrator. Without this the orchestrator falls back to
  // DEFAULT_COST_CAP (15/¢50) regardless of what the user set in
  // .qaira/config.yaml. The same pattern as the gateConfig fix.
  const costCap: NonNullable<ConstructorParameters<typeof Orchestrator>[0]['costCap']> =
    capFromConfig(config);
  const filesWritten: string[] = [];
  // `--run` files defects for the generated tests where `defects.target` says.
  if (opts.run === true) Object.assign(args, defectTargetArgs(config.defects));
  const defectClient =
    opts.run === true
      ? (opts.mcpClient ?? defectMcpClient(config.defects, storage, auditLogger))
      : undefined;
  const orchestrator = new Orchestrator({
    prepareGeneratedTests: createGeneratedTestPreparer({
      cwd,
      version: getQairaVersion(),
      overwrite: opts.force === true,
      onPublished: ({ created, overwritten }) => {
        for (const file of [...created, ...(overwritten ?? []).map((o) => o.path)]) {
          if (!filesWritten.includes(file)) filesWritten.push(file);
        }
      },
    }),
    ...(opts.executionAdapter ? { executionAdapter: opts.executionAdapter } : {}),
    storage,
    auditLogger,
    llm,
    skills,
    costCap,
    ...(Object.keys(gateConfig).length > 0 ? { gateConfig } : {}),
    ...(defectClient !== undefined ? { mcpClient: defectClient } : {}),
  });

  const events: OrchestratorEvent[] = [];
  const shownValidation: ShownValidation = { diagnostics: new Set() };
  const onEvent = (event: OrchestratorEvent): void => {
    events.push(event);
    if (opts.quiet) return;
    if (opts.json === true) {
      process.stdout.write(JSON.stringify(event) + '\n');
    } else {
      if (
        event.kind === 'generation_validated' &&
        !validationReportIsNew(event.report, shownValidation)
      ) {
        return;
      }
      const line = renderTextLine(event);
      if (line !== null) process.stdout.write(line);
    }
  };

  try {
    // --workflow <id> resumes a prior workflow that was interrupted
    // (crashed, timed out, or blocked-then-resolved) instead of starting
    // a fresh one — it rebuilds prior from the audit log and continues
    // from the stored state, so the design/write work already done isn't
    // re-paid for. Otherwise start a new workflow.
    let result;
    if (opts.workflowId !== undefined) {
      const resumeOpts: Parameters<Orchestrator['resumeWorkflow']>[1] = { onEvent };
      if (memory !== null) resumeOpts.qairaMemoryFull = memory;
      if (opts.cancelSignal !== undefined) resumeOpts.cancelSignal = opts.cancelSignal;
      // `--run` given on resume applies even if the workflow started without it.
      if (opts.run === true) resumeOpts.argOverrides = { run: true };
      try {
        result = await orchestrator.resumeWorkflow(opts.workflowId, resumeOpts);
      } catch (err) {
        // An unknown id is user error (bad --workflow), not an internal
        // bug — surface it cleanly instead of a stack trace.
        const message = (err as Error).message ?? String(err);
        if (
          /not[_ ]found/i.test((err as { code?: string }).code ?? '') ||
          /not found/i.test(message)
        ) {
          return {
            exitCode: ExitCode.USER_ERROR,
            filesWritten: [],
            events,
            error: { code: 'qaira.test.workflow_not_found', message },
          };
        }
        // Another process holds the workflow (or a stopped one's lease has
        // not expired yet): a user-resolvable state, not a Qaira bug.
        if ((err as { code?: string }).code === 'qaira.orchestrator.already_running') {
          return {
            exitCode: ExitCode.USER_ERROR,
            filesWritten: [],
            events,
            error: { code: 'qaira.orchestrator.already_running', message },
          };
        }
        throw err;
      }
    } else {
      const startOpts: Parameters<Orchestrator['startWorkflow']>[0] = {
        command: 'test',
        mode,
        args,
        onEvent,
      };
      if (memory !== null) startOpts.qairaMemoryFull = memory;
      if (opts.cancelSignal !== undefined) startOpts.cancelSignal = opts.cancelSignal;
      result = await orchestrator.startWorkflow(startOpts);
    }

    // Publication has already completed under the workflow lease, before success/execution.
    if (filesWritten.length > 0) {
      const writeKey = Object.keys(result.outputs).find((key) => key.startsWith('write.'));
      const write = (writeKey === undefined ? undefined : result.outputs[writeKey]) as
        | { importsRequired?: string[]; qairaMdSuggestions?: string[] }
        | undefined;
      const importsRequired = write?.importsRequired ?? [];
      const qairaMdSuggestions = write?.qairaMdSuggestions ?? [];
      if (!opts.quiet && opts.json !== true) {
        process.stdout.write(`\nPublished ${filesWritten.length} new file(s):\n`);
        for (const f of filesWritten) process.stdout.write(`  ${f}\n`);

        // F9: surface review-time signals the writing skill produced.
        // Without this, users miss critical info — most importantly any
        // npm packages the generated code imports that aren't already
        // installed (e.g. @axe-core/playwright for accessibility specs).
        const missingDeps = filterUninstalledDeps(cwd, importsRequired);
        if (missingDeps.length > 0) {
          process.stdout.write(
            `\n⚠ Missing dependencies — install before running the generated tests:\n`,
          );
          const installCmd = detectInstallCommand(cwd);
          for (const dep of missingDeps) {
            process.stdout.write(`  ${installCmd} ${dep}\n`);
          }
        }

        if (qairaMdSuggestions.length > 0) {
          process.stdout.write(
            `\nReview notes (${qairaMdSuggestions.length}) from the writing skill — worth reading before merging:\n`,
          );
          for (const note of qairaMdSuggestions) {
            const oneLine = note.replace(/\s*\n\s*/g, ' ').trim();
            process.stdout.write(`  • ${oneLine}\n`);
          }
        }
      }
    }

    // When `--run` executed the generated specs, the running handler
    // records the outcome under `execute.playwright`. A failing run must
    // NOT exit 0 — surface the same pass/fail summary + exit code as
    // `qaira run`, so CI gating on `qaira test --run` actually works.
    let runSummary: TestCommandResult['runSummary'];
    const execOut = result.outputs['execute.playwright'] as
      | {
          runStatus?: string;
          passedCount?: number;
          failedCount?: number;
          flakyCount?: number;
          skippedCount?: number;
          testResults?: Array<{ testFile: string; status: string }>;
        }
      | undefined;
    if (execOut?.runStatus !== undefined) {
      const byFile = summarizeGeneratedRun(
        generatedSpecFiles(result.outputs) ?? [],
        Array.isArray(execOut.testResults) ? execOut.testResults : [],
        testDir,
      );
      runSummary = {
        runStatus: execOut.runStatus,
        passedCount: execOut.passedCount ?? 0,
        failedCount: execOut.failedCount ?? 0,
        flakyCount: execOut.flakyCount ?? 0,
        skippedCount: execOut.skippedCount ?? 0,
        files: byFile.files,
        otherResults: byFile.otherResults,
      };
      const blockedCount = Array.isArray(execOut.testResults)
        ? execOut.testResults.filter((tr) => tr.status === 'blocked').length
        : 0;
      if (!opts.quiet && opts.json !== true) {
        process.stdout.write('\nRan only the spec files this workflow generated:\n');
        for (const f of byFile.files) {
          process.stdout.write(
            `  ${f.file}: ${f.passed} passed, ${f.failed} failed` +
              (f.flaky > 0 ? `, ${f.flaky} flaky` : '') +
              (f.skipped > 0 ? `, ${f.skipped} skipped` : '') +
              '\n',
          );
        }
        if (byFile.otherResults > 0) {
          process.stdout.write(
            `  ⚠ ${byFile.otherResults} result(s) came from specs this workflow did not ` +
              'generate; no defects are filed for them.\n',
          );
        }
        process.stdout.write(
          `\nTest execution result: ${runSummary.passedCount} passed, ` +
            `${runSummary.failedCount} failed` +
            (runSummary.flakyCount > 0 ? `, ${runSummary.flakyCount} flaky` : '') +
            (runSummary.skippedCount > 0 ? `, ${runSummary.skippedCount} skipped` : '') +
            (blockedCount > 0 ? `, ${blockedCount} blocked (missing contract or fixture)` : '') +
            `\n`,
        );
      }
      // What the AI decided about the failures, as `qaira run` prints it
      // (OpenAI live run: `test --run` showed only the counts).
      if (!opts.quiet && opts.json !== true && result.workflowId !== undefined) {
        const text = renderRunSummary(buildRunSummary(storage.db, result.workflowId), {
          noDefect: false,
        });
        if (text.length > 0) process.stdout.write(`\n${text}`);
      }
    }

    const exitCode = exitCodeForStatus(result.status, result.blockedReason, runSummary);
    return {
      exitCode,
      workflowId: result.workflowId,
      filesWritten,
      events,
      ...(runSummary !== undefined ? { runSummary } : {}),
      ...(result.status === 'failed'
        ? {
            error: keyRejectedError(auditLogger, result.workflowId, result.blockedReason) ?? {
              code: failureReasonCode(result.blockedReason) ?? 'qaira.test.workflow_failed',
              message: result.blockedReason ?? 'workflow failed',
            },
          }
        : {}),
    };
  } finally {
    if (defectClient !== undefined && opts.mcpClient === undefined) await defectClient.close();
    if (ownsStorage) storage.close();
  }
}
