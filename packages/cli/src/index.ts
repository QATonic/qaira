import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command, CommanderError, InvalidArgumentError, Option } from 'commander';
import type { ConfigVerb } from './commands/config.js';
import type { DoctorCheck, DoctorFixAction } from './commands/doctor.js';
import type { McpVerb } from './commands/mcp.js';
import type { XrayVerb } from './commands/xray.js';
import type { ConfigSelection } from './config-loader.js';
import { ExitCode, type ExitCode as ExitCodeValue } from './exit-codes.js';
import { isLlmFailure } from './llm-errors.js';
import { meetsMinimumNode, unsupportedNodeMessage } from './node-version.js';
import { SNAPSHOT_CHECK_HELP, SNAPSHOT_SPEC_HELP } from './snapshot-spec.js';
import {
  formatCommandError,
  serializeCliOutput,
  writeCliOutput,
  type CliOutputMode,
  type CommandError,
} from './protocol.js';
import { fractionArg, intArg, permissionClassesArg } from './arg-parsers.js';
import { cancelOnSigint } from './cancel.js';
import { splitPlaywrightArgs } from './passthrough.js';
import { getQairaVersion } from './version.js';
import { installDeprecationWarningFilter } from './warnings.js';

type CommandResult = {
  exitCode: ExitCodeValue;
  error?: CommandError;
};

function outputMode(opts: Record<string, unknown>): CliOutputMode | undefined {
  if (opts['jsonl'] === true) return 'jsonl';
  if (opts['json'] === true) return 'json';
  return undefined;
}

function commandIo(opts: Record<string, unknown>): { json: false; quiet: boolean } {
  return {
    // Public machine output is serialized once by the dispatcher. Command
    // functions stay quiet so legacy ad-hoc JSON cannot leak into the stream.
    json: false,
    quiet: opts['quiet'] === true || outputMode(opts) !== undefined,
  };
}

function configSelection(
  globalOpts: Record<string, unknown>,
  cliOverrides: Record<string, unknown> = {},
): ConfigSelection {
  const selection: ConfigSelection = { cliOverrides };
  if (typeof globalOpts['orgConfig'] === 'string') {
    selection.organizationConfigPath = globalOpts['orgConfig'];
  }
  if (typeof globalOpts['config'] === 'string') selection.configPath = globalOpts['config'];
  if (typeof globalOpts['profile'] === 'string') selection.profile = globalOpts['profile'];
  if (
    globalOpts['mode'] === 'LITE' ||
    globalOpts['mode'] === 'FULL' ||
    globalOpts['mode'] === 'TRUST'
  ) {
    selection.cliOverrides = { ...cliOverrides, mode: globalOpts['mode'] };
  }
  return selection;
}

/**
 * The program's global options (--json, --quiet, --config…) from a subcommand at
 * any depth. Reading a fixed parent level broke for `xray baseline set` and
 * `xray volatility show`, one level deeper than other subcommands (Qaira-006).
 */
function globalOptsOf(command: {
  parent?: unknown;
  opts?: () => Record<string, unknown>;
}): Record<string, unknown> {
  let node = command;
  while (node.parent !== undefined && node.parent !== null) node = node.parent as typeof command;
  return node.opts?.() ?? {};
}

function finishCommand<T extends CommandResult>(
  command: string,
  result: T,
  opts: Record<string, unknown>,
): never {
  const mode = outputMode(opts);
  if (mode !== undefined) {
    writeCliOutput(command, result, mode);
  } else if (result.error !== undefined) {
    process.stderr.write(formatCommandError(result.error, opts['verbose'] === true));
  }
  process.exit(result.exitCode);
}

/**
 * `finishCommand` for commands that run workflows: first seal each workflow
 * the command finished (signed artifact manifest, v0.6), including ones
 * `qaira review` resumed. The sealing module (and the runtime it loads) is
 * imported only here, keeping it off the CLI's cold-start path.
 */
async function finishWorkflowCommand<T extends CommandResult>(
  command: string,
  result: T,
  opts: Record<string, unknown>,
): Promise<never> {
  const { workflowId, resumedWorkflows } = result as {
    workflowId?: unknown;
    resumedWorkflows?: unknown;
  };
  const ids = [
    ...(typeof workflowId === 'string' ? [workflowId] : []),
    ...(Array.isArray(resumedWorkflows)
      ? resumedWorkflows.filter((id): id is string => typeof id === 'string')
      : []),
  ];
  if (ids.length > 0) {
    try {
      const { sealFinishedWorkflow } = await import('./manifest-seal.js');
      for (const id of ids) sealFinishedWorkflow(process.cwd(), id);
    } catch (err) {
      process.stderr.write(
        `[qaira] could not seal artifact manifests: ${(err as Error).message}\n`,
      );
    }
  }
  return finishCommand(command, result, opts);
}

function outputModeFromArgv(argv: string[]): CliOutputMode | undefined {
  // Help and version remain human-readable surfaces even if a machine flag is
  // also present; they are explicitly outside the protocol contract.
  if (argv.some((arg) => arg === '--help' || arg === '-h' || arg === '--version' || arg === '-V')) {
    return undefined;
  }
  if (argv.includes('--jsonl')) return 'jsonl';
  if (argv.includes('--json')) return 'json';
  return undefined;
}

/**
 * `--json`/`--jsonl`: Commander must not print human usage text or exit on a
 * parse error; the error becomes the one protocol record. Applied to every
 * command — subcommands don't inherit it, so an unknown option or a missing
 * argument used to print plain text and no JSON (live test).
 */
export function applyMachineMode(program: Command): void {
  const visit = (cmd: Command): void => {
    cmd.configureOutput({ writeOut: () => {}, writeErr: () => {} }).exitOverride();
    for (const sub of cmd.commands) visit(sub);
  };
  visit(program);
}

function machineErrorCode(err: Error): string {
  if (err instanceof CommanderError) {
    const reason = err.code
      .replace(/^commander\./, '')
      .replace(/([a-z0-9])([A-Z])/g, '$1.$2')
      .replace(/_/g, '.')
      .toLowerCase();
    return `qaira.cli.${reason}`;
  }
  const code = (err as Error & { code?: unknown }).code;
  return typeof code === 'string' && code.startsWith('qaira.') ? code : 'qaira.cli.crash';
}

/** `--mode` value: LITE, FULL or TRUST in any case; anything else is a usage error. */
function parseMode(value: string): 'LITE' | 'FULL' | 'TRUST' {
  const mode = value.toUpperCase();
  if (mode === 'LITE' || mode === 'FULL' || mode === 'TRUST') return mode;
  throw new InvalidArgumentError(`"${value}" is not a mode; use LITE, FULL or TRUST.`);
}

/**
 * A subcommand option that shares its name with a root option (`--workflow`,
 * `--mode`, `--non-interactive`). Commander parses root options anywhere on
 * the line, so the root receives the value and the subcommand's own opts never
 * see it (live test H3). Read the subcommand's value, else the root's.
 */
function sharedOption(command: Command, cmdOpts: Record<string, unknown>, name: string): unknown {
  return cmdOpts[name] ?? command.optsWithGlobals()[name];
}

/**
 * Build the Commander program. Exported so tests can introspect the parser
 * without spawning a subprocess.
 */
export function buildProgram(): Command {
  const program = new Command();

  program
    .name('qaira')
    .description('AI QA engineer in your terminal')
    .version(getQairaVersion(), '-V, --version', 'print Qaira version, exit 0')
    .option('--workflow <id>', 'explicitly set or resume a workflow ID')
    .option('--mode <mode>', 'override mode for this run (LITE | FULL | TRUST)', parseMode)
    .option('--org-config <path>', 'organization policy config (or QAIRA_ORG_CONFIG)')
    .option('--config <path>', 'additional repository config file')
    .option('--profile <name>', 'named profile under .qaira/profiles (or QAIRA_PROFILE)')
    .option('--non-interactive', 'disable interactive prompts')
    .option('--verbose', 'log level: debug')
    .option('--debug', 'log level: trace')
    .option('--quiet', 'only errors to stderr; minimum stdout output')
    .addOption(new Option('--json', 'emit one versioned result object').conflicts('jsonl'))
    .addOption(
      new Option('--jsonl', 'emit versioned event records and a final result').conflicts('json'),
    )
    .option('--no-color', 'disable ANSI color')
    .option('-p, --print <task>', 'run the agent on one task without prompts, then exit (headless)')
    .option(
      '--allow <classes>',
      'agent permission classes allowed without asking: read,observe,write,execute,external',
      permissionClassesArg,
    )
    .option('--continue', 'continue the most recent agent session in this project')
    .addOption(
      new Option('--resume <session>', 'continue a saved agent session by id').conflicts(
        'continue',
      ),
    )
    .showHelpAfterError()
    // Bare `qaira` opens the interactive agent session; `qaira -p "<task>"`
    // runs one task headless (Qaira 0.2).
    .action(async (_cmdOpts: Record<string, unknown>, command: Command) => {
      const globalOpts = command.opts();
      // A word that is not a command reaches the root action as an argument.
      const stray = command.args[0];
      if (stray !== undefined) {
        command.error(`error: unknown command '${stray}'`, {
          exitCode: 1,
          code: 'commander.unknownCommand',
        });
      }
      const mode =
        globalOpts['mode'] === 'LITE' ||
        globalOpts['mode'] === 'FULL' ||
        globalOpts['mode'] === 'TRUST'
          ? { mode: globalOpts['mode'] }
          : {};
      const allow = Array.isArray(globalOpts['allow']) ? { allow: globalOpts['allow'] } : {};
      const resume =
        typeof globalOpts['resume'] === 'string'
          ? { resume: { sessionId: globalOpts['resume'] } }
          : globalOpts['continue'] === true
            ? { resume: { latest: true as const } }
            : {};
      if (typeof globalOpts['print'] !== 'string') {
        // The interactive session needs a person at a terminal; anywhere
        // else (pipes, CI, --json) bare `qaira` prints help as before.
        const interactive =
          process.stdin.isTTY === true &&
          process.stdout.isTTY === true &&
          globalOpts['nonInteractive'] !== true &&
          outputMode(globalOpts) === undefined;
        if (!interactive) {
          if (resume.resume !== undefined) {
            command.error(
              'error: --continue and --resume need a terminal, or a task with -p "<task>"',
              { exitCode: 1, code: 'commander.invalidArgument' },
            );
          }
          command.help();
          return;
        }
        const { runInteractive } = await import('./agent/interactive.js');
        const session = await runInteractive({
          version: getQairaVersion(),
          configSelection: configSelection(globalOpts),
          ...mode,
          ...allow,
          ...resume,
        });
        finishCommand('agent', session, globalOpts);
      }
      const { runHeadless } = await import('./agent/headless.js');
      const cancel = cancelOnSigint();
      let result;
      try {
        result = await runHeadless({
          prompt: globalOpts['print'],
          ...commandIo(globalOpts),
          configSelection: configSelection(globalOpts),
          cancelSignal: cancel.signal,
          ...allow,
          ...mode,
          ...resume,
        });
      } finally {
        cancel.dispose();
      }
      finishCommand('agent', result, globalOpts);
    });

  program
    .command('init [path]')
    .description('Bootstrap a project: create .qaira/, QAIRA.md, run migrations')
    .option(
      '--mode <mode>',
      'mode to write to config (LITE | FULL; TRUST is per command)',
      parseMode,
    )
    // Any other value used to be accepted silently (live test).
    .addOption(
      new Option('--framework <name>', 'test framework (only "playwright" in v0.1)').choices([
        'playwright',
      ]),
    )
    .option('--test-dir <path>', 'relative path to test directory')
    .option('--non-interactive', 'skip prompts; use defaults')
    .option(
      '--force',
      'replace an existing .qaira/ and regenerate QAIRA.md (your edits to it are lost)',
    )
    .action(async (cwdArg: string | undefined, cmdOpts: Record<string, unknown>, command) => {
      const { runInit } = await import('./commands/init.js');
      const globalOpts = command.parent?.opts() ?? {};
      const initOpts: Parameters<typeof runInit>[0] = {
        nonInteractive: Boolean(sharedOption(command, cmdOpts, 'nonInteractive')),
        force: Boolean(cmdOpts['force']),
      };
      if (cwdArg !== undefined) initOpts.cwd = cwdArg;
      const mode = sharedOption(command, cmdOpts, 'mode');
      if (typeof mode === 'string') {
        initOpts.mode = mode as 'LITE' | 'FULL' | 'TRUST';
      }
      if (cmdOpts['framework'] === 'playwright') initOpts.framework = 'playwright';
      if (typeof cmdOpts['testDir'] === 'string') initOpts.testDir = cmdOpts['testDir'];

      const result = runInit(initOpts);

      if (result.error !== undefined || outputMode(globalOpts) !== undefined) {
        finishCommand('init', result, globalOpts);
      }

      const detected = result.detection!;
      const lines: string[] = [];
      lines.push(`✓ Created ${path.relative(process.cwd(), result.qairaDir!)}/`);
      if (detected.hasPlaywright) {
        lines.push(`✓ Detected: Playwright ${detected.playwrightVersion}`);
      } else {
        lines.push('⚠ Playwright not detected — install before running `qaira run`');
      }
      // The directory written to config: --test-dir wins over detection (live test).
      lines.push(
        `✓ Test directory: ${typeof cmdOpts['testDir'] === 'string' ? cmdOpts['testDir'] : (result.detection!.testDir ?? 'tests')}/`,
      );
      lines.push(
        `✓ Migrations: ${result.migrations?.applied.length ?? 0} applied, ${result.migrations?.skipped.length ?? 0} already present`,
      );
      const key = result.auditKey;
      if (key?.error !== undefined) {
        lines.push(`⚠ Audit signing key not set up: ${key.error}`);
        lines.push('  History still works, but a rewritten audit log cannot be detected.');
      } else if (key?.source === 'env') {
        lines.push(`✓ Audit signing key: QAIRA_AUDIT_KEY (id ${key.id})`);
      } else if (key !== undefined) {
        lines.push(
          `✓ Audit signing key: ${key.created ? 'created' : 'using'} ${key.path} (id ${key.id})`,
        );
        if (key.created) {
          lines.push(
            '  Keep it private and back it up; it is what makes `history --verify` able to',
          );
          lines.push('  detect a rewritten audit log. Never commit it.');
        }
      }
      lines.push('');
      lines.push('Next steps:');
      lines.push('  qaira test "your first feature"');
      lines.push('  qaira doctor       # verify setup');
      process.stdout.write(lines.join('\n') + '\n');
      process.exit(ExitCode.SUCCESS);
    });

  program
    .command('doctor')
    .description('Health-check the Qaira environment')
    .option(
      '--deep',
      'also start every enabled MCP server and list its tools (read-only; no model calls beyond the key check)',
    )
    .option('--fix', 'apply only allowlisted safe local fixes; never installs or calls providers')
    .option('--offline', 'skip the live API key check (no call to the LLM provider)')
    .option(
      '--category <category>',
      'restrict checks: system|project|storage|config|provider|runner|integration|security',
    )
    .option(
      '--env',
      'print only the env-var snapshot Qaira reads (redacted; safe to paste in bug reports)',
    )
    .action(async (cmdOpts: Record<string, unknown>, command) => {
      const {
        formatEnvSnapshot,
        isDoctorCategory,
        runDoctor,
        runDoctorDeep,
        runDoctorEnv,
        runDoctorFix,
        withProviderKeyCheck,
      } = await import('./commands/doctor.js');
      const globalOpts = command.parent?.opts() ?? {};
      const category = cmdOpts['category'];
      if (category !== undefined && !isDoctorCategory(category)) {
        finishCommand(
          'doctor',
          {
            exitCode: ExitCode.USER_ERROR,
            error: {
              code: 'qaira.doctor.invalid_category',
              message: `unknown doctor category "${String(category)}"`,
            },
          },
          globalOpts,
        );
      }
      if (
        cmdOpts['env'] === true &&
        (cmdOpts['deep'] === true || cmdOpts['fix'] === true || category !== undefined)
      ) {
        finishCommand(
          'doctor',
          {
            exitCode: ExitCode.USER_ERROR,
            error: {
              code: 'qaira.doctor.incompatible_options',
              message: '--env cannot be combined with --deep, --fix, or --category',
            },
          },
          globalOpts,
        );
      }
      if (cmdOpts['env'] === true) {
        const r = runDoctorEnv();
        if (outputMode(globalOpts) !== undefined) {
          finishCommand('doctor.env', r, globalOpts);
        }
        process.stdout.write(formatEnvSnapshot(r.envSnapshot));
        process.exit(r.exitCode);
      }
      if (cmdOpts['deep'] === true && cmdOpts['fix'] === true) {
        finishCommand(
          'doctor',
          {
            exitCode: ExitCode.USER_ERROR,
            error: {
              code: 'qaira.doctor.incompatible_options',
              message: '--deep is read-only and cannot be combined with --fix',
            },
          },
          globalOpts,
        );
      }
      const doctorOptions = {
        ...(category === undefined ? {} : { category }),
        configSelection: configSelection(globalOpts),
        offline: cmdOpts['offline'] === true,
      };
      // --fix never calls providers; otherwise check the key with the provider
      // unless --offline (defect 20).
      const result =
        cmdOpts['deep'] === true
          ? await withProviderKeyCheck(await runDoctorDeep(doctorOptions), doctorOptions)
          : cmdOpts['fix'] === true
            ? runDoctorFix(doctorOptions)
            : await withProviderKeyCheck(runDoctor(doctorOptions), doctorOptions);
      if (outputMode(globalOpts) !== undefined) {
        finishCommand('doctor', result, globalOpts);
      }
      process.stdout.write(formatDoctor(result.checks) + '\n');
      if ('fixes' in result && Array.isArray(result.fixes)) {
        process.stdout.write(formatDoctorFixes(result.fixes as DoctorFixAction[]) + '\n');
      }
      process.exit(result.exitCode);
    });

  program
    .command('test <description>')
    .description(
      'GENERATE test files from a feature description (design → write); --run also executes them',
    )
    // Enumerated options are validated before any workflow or model call: an
    // unknown --type silently became a paid web workflow (Qaira-004).
    .addOption(new Option('--type <type>', 'testing type').choices(['web', 'api']).default('web'))
    .option('--api-spec <path>', 'path to an OpenAPI spec (required when --type=api)')
    .option('--base-url <url>', 'override app.baseUrl from .qaira/config.yaml for this run')
    .addOption(
      new Option(
        '--scope <scope>',
        'design scope: minimal (~3 scenarios), standard, exhaustive (~15-25 scenarios)',
      )
        .choices(['minimal', 'standard', 'exhaustive'])
        .default('standard'),
    )
    .option('--run', 'execute only the generated spec files immediately after generating')
    .option(
      '--no-ground',
      'skip DOM grounding (do not capture the live page before writing locators)',
    )
    .option('--out <path>', 'override default test output directory')
    .option(
      '--force',
      'replace existing files the generated suite collides with (their current contents are lost)',
    )
    .option(
      '--feature-name <name>',
      'override the auto-detected feature name (names the spec file: tests/<suite>/<feature>.spec.ts)',
    )
    .option('--yes', 'auto-approve any blocking gate for this run (non-interactive)')
    .option(
      '--workflow <id>',
      'resume a prior workflow interrupted mid-run instead of starting fresh',
    )
    .action(async (description: string, cmdOpts: Record<string, unknown>, command) => {
      const { runTest } = await import('./commands/test.js');
      const globalOpts = command.parent?.opts() ?? {};
      const opts: Parameters<typeof runTest>[0] = {
        description,
        testType: cmdOpts['type'] === 'api' ? 'api' : 'web',
        run: Boolean(cmdOpts['run']),
        force: cmdOpts['force'] === true,
        nonInteractive: Boolean(globalOpts['nonInteractive']),
        ...commandIo(globalOpts),
        noColor: globalOpts['color'] === false,
        configSelection: configSelection(
          globalOpts,
          typeof cmdOpts['baseUrl'] === 'string' ? { app: { baseUrl: cmdOpts['baseUrl'] } } : {},
        ),
      };
      if (typeof cmdOpts['apiSpec'] === 'string') opts.apiSpec = cmdOpts['apiSpec'];
      if (typeof cmdOpts['baseUrl'] === 'string') opts.baseUrl = cmdOpts['baseUrl'];
      // Commander maps `--no-ground` to cmdOpts.ground === false.
      if (cmdOpts['ground'] === false) opts.noGround = true;
      if (typeof cmdOpts['out'] === 'string') opts.out = cmdOpts['out'];
      if (typeof cmdOpts['featureName'] === 'string') opts.featureName = cmdOpts['featureName'];
      if (cmdOpts['yes'] === true) opts.yes = true;
      const workflow = sharedOption(command, cmdOpts, 'workflow');
      if (typeof workflow === 'string') opts.workflowId = workflow;
      if (
        cmdOpts['scope'] === 'minimal' ||
        cmdOpts['scope'] === 'standard' ||
        cmdOpts['scope'] === 'exhaustive'
      ) {
        opts.scope = cmdOpts['scope'];
      }
      if (
        globalOpts['mode'] === 'LITE' ||
        globalOpts['mode'] === 'FULL' ||
        globalOpts['mode'] === 'TRUST'
      ) {
        opts.mode = globalOpts['mode'];
      }

      const cancel = cancelOnSigint();
      opts.cancelSignal = cancel.signal;
      let result;
      try {
        result = await runTest(opts);
      } finally {
        cancel.dispose();
      }
      await finishWorkflowCommand('test', result, globalOpts);
    });

  program
    .command('run [pattern]')
    .description(
      'EXECUTE existing Playwright tests, classify failures, auto-heal the first broken locator inline, file defects',
    )
    .option('--no-classify', 'skip LLM classification of failures')
    .option('--no-heal', 'skip auto-healing on locator failures')
    .option('--no-heal-verify', 'skip the re-run that confirms an applied heal')
    .option('--no-defect', 'skip defect creation for real failures')
    .option('--retry <n>', 'retry failed tests N times before classifying', intArg(0))
    .option('--workers <n>', 'Playwright workers count', intArg(1))
    .option('--headed', 'run browser headed')
    .option('--xray [level]', 'capture network traffic (headers|summary|full; default summary)')
    .option(
      '--xray-strict',
      'fail (exit 6) when UI-green tests have a backend divergence (implies --xray)',
    )
    .option('--workflow <id>', 'attach to an existing workflow id')
    .action(async (pattern: string | undefined, cmdOpts: Record<string, unknown>, command) => {
      const { runRun } = await import('./commands/run.js');
      const globalOpts = command.parent?.opts() ?? {};
      const opts: Parameters<typeof runRun>[0] = {
        // Commander turns --no-X flags into `X: false` (default true);
        // we want true when the user passed --no-classify.
        noClassify: cmdOpts['classify'] === false,
        noHeal: cmdOpts['heal'] === false,
        noHealVerify: cmdOpts['healVerify'] === false,
        noDefect: cmdOpts['defect'] === false,
        headed: Boolean(cmdOpts['headed']),
        ...commandIo(globalOpts),
        noColor: globalOpts['color'] === false,
        configSelection: configSelection(globalOpts),
      };
      // `run [pattern] -- <playwright args>`: Commander also hands the first
      // argument after `--` to [pattern]; it belongs to Playwright.
      const rawArgs = (command.parent as { rawArgs?: string[] } | null)?.rawArgs ?? process.argv;
      const split = splitPlaywrightArgs(rawArgs, pattern);
      if (!split.ok) {
        finishCommand(
          'run',
          {
            exitCode: ExitCode.USER_ERROR,
            error: { code: 'qaira.run.reserved_playwright_arg', message: split.message },
          },
          globalOpts,
        );
      }
      if (split.pattern !== undefined) opts.pattern = split.pattern;
      if (split.playwrightArgs.length > 0) opts.playwrightArgs = split.playwrightArgs;
      if (typeof cmdOpts['retry'] === 'number') opts.retry = cmdOpts['retry'];
      if (typeof cmdOpts['workers'] === 'number') opts.workers = cmdOpts['workers'];
      const workflow = sharedOption(command, cmdOpts, 'workflow');
      if (typeof workflow === 'string') opts.workflowId = workflow;
      // --xray (bare) → true; --xray=full → 'full'. Validate the level string.
      const xrayVal = cmdOpts['xray'];
      if (xrayVal === true) opts.xray = true;
      else if (xrayVal === 'headers' || xrayVal === 'summary' || xrayVal === 'full') {
        opts.xray = xrayVal;
      } else if (typeof xrayVal === 'string') {
        finishCommand(
          'run',
          {
            exitCode: ExitCode.USER_ERROR,
            error: {
              code: 'qaira.run.bad_xray_level',
              message: `--xray must be headers|summary|full (got "${xrayVal}")`,
            },
          },
          globalOpts,
        );
      }
      if (cmdOpts['xrayStrict'] === true) opts.xrayStrict = true;
      if (
        globalOpts['mode'] === 'LITE' ||
        globalOpts['mode'] === 'FULL' ||
        globalOpts['mode'] === 'TRUST'
      ) {
        opts.mode = globalOpts['mode'];
      }

      const cancel = cancelOnSigint();
      opts.cancelSignal = cancel.signal;
      let result;
      try {
        result = await runRun(opts);
      } finally {
        cancel.dispose();
      }
      await finishWorkflowCommand('run', result, globalOpts);
    });

  program
    .command('fix [target]')
    .description(
      'Repair ONE specific broken test you select (targeted heal + re-verify) — vs `run` which auto-heals inline',
    )
    .option('--auto', 'auto-apply fixes regardless of mode (TRUST behavior)')
    .option('--dry-run', "propose fix, show patch, don't apply")
    .option('--last-failure', 'fix the test from the most recent failed run')
    .addHelpText(
      'after',
      `
Exit codes:
  0  fix applied and the test passes again, or (--dry-run) a valid patch was proposed
  1  no fix found, the patch was rejected, or the re-run still failed
  2  patch proposed but waiting for review (LITE/FULL mode without --auto)
  4  LLM error (API key missing or rejected, rate limit, timeout)
`,
    )
    .option('--scenario <id>', 'fix a specific scenario by ID')
    .option(
      '--keep-failed-patch',
      'keep the patch on disk even if the re-run still fails (default: roll back)',
    )
    .action(async (target: string | undefined, cmdOpts: Record<string, unknown>, command) => {
      const { runFix } = await import('./commands/fix.js');
      const globalOpts = command.parent?.opts() ?? {};
      const opts: Parameters<typeof runFix>[0] = {
        auto: Boolean(cmdOpts['auto']),
        dryRun: Boolean(cmdOpts['dryRun']),
        lastFailure: Boolean(cmdOpts['lastFailure']),
        keepFailedPatch: Boolean(cmdOpts['keepFailedPatch']),
        ...commandIo(globalOpts),
        configSelection: configSelection(globalOpts),
      };
      if (target !== undefined) opts.target = target;
      if (typeof cmdOpts['scenario'] === 'string') opts.scenarioId = cmdOpts['scenario'];
      if (
        globalOpts['mode'] === 'LITE' ||
        globalOpts['mode'] === 'FULL' ||
        globalOpts['mode'] === 'TRUST'
      ) {
        opts.mode = globalOpts['mode'];
      }

      const result = await runFix(opts);
      await finishWorkflowCommand('fix', result, globalOpts);
    });

  const snapshot = program
    .command('snapshot')
    .description('Manage visual baselines (init-spec / capture / check / review)');

  snapshot
    .command('init-spec')
    .description('Write a starter visual spec (one snapshot of "/" at your configured viewports)')
    .argument('[path]', 'where to write it (default: visual-spec.json)')
    .option('--force', 'overwrite an existing file')
    .action(async (specPath: string | undefined, cmdOpts: Record<string, unknown>, command) => {
      const { runSnapshotInitSpec } = await import('./commands/snapshot.js');
      const globalOpts = globalOptsOf(command);
      const opts: Parameters<typeof runSnapshotInitSpec>[0] = {
        force: Boolean(cmdOpts['force']),
        quiet: commandIo(globalOpts).quiet,
        configSelection: configSelection(globalOpts),
      };
      if (specPath !== undefined) opts.path = specPath;
      const result = await runSnapshotInitSpec(opts);
      finishCommand('snapshot.init-spec', result, globalOpts);
    });

  snapshot
    .command('capture')
    .description('Capture or update baselines for the snapshots in a visual spec file')
    .option('--spec <path>', 'path to the visual spec JSON file (format below)')
    .addHelpText('after', SNAPSHOT_SPEC_HELP)
    .option('--feature <name>', 'only capture snapshots whose name contains <name>')
    .option('--viewport <name>', 'only capture this viewport')
    .option('--update', 'overwrite existing baselines without prompting')
    .action(async (cmdOpts: Record<string, unknown>, command) => {
      const { runSnapshotCapture } = await import('./commands/snapshot.js');
      const globalOpts = globalOptsOf(command);
      const opts: Parameters<typeof runSnapshotCapture>[0] = {
        update: Boolean(cmdOpts['update']),
        ...commandIo(globalOpts),
        configSelection: configSelection(globalOpts),
      };
      if (typeof cmdOpts['spec'] === 'string') opts.spec = cmdOpts['spec'];
      if (typeof cmdOpts['feature'] === 'string') opts.feature = cmdOpts['feature'];
      if (typeof cmdOpts['viewport'] === 'string') opts.viewport = cmdOpts['viewport'];
      const result = await runSnapshotCapture(opts);
      await finishWorkflowCommand('snapshot.capture', result, globalOpts);
    });

  snapshot
    .command('review')
    .description(
      'Approve/reject pending VISUAL DIFFs (screenshot regressions) — not workflow gates (see top-level `review`)',
    )
    .option('--workflow <id>', 'restrict to one workflow id')
    .option(
      '--auto-apply',
      'non-interactive: apply high-confidence classifier suggestions; leave uncertain diffs pending',
    )
    .option(
      '--auto-apply-threshold <n>',
      'confidence floor for --auto-apply (default 0.85)',
      fractionArg,
    )
    .action(async (cmdOpts: Record<string, unknown>, command) => {
      const { runSnapshotReview } = await import('./commands/snapshot-review.js');
      const globalOpts = globalOptsOf(command);
      const opts: Parameters<typeof runSnapshotReview>[0] = {
        nonInteractive: Boolean(globalOpts['nonInteractive']),
        ...commandIo(globalOpts),
      };
      if (cmdOpts['autoApply'] === true) opts.autoApply = true;
      if (typeof cmdOpts['autoApplyThreshold'] === 'number') {
        opts.autoApplyThreshold = cmdOpts['autoApplyThreshold'];
      }
      // The root's --workflow shadows this one; see sharedOption.
      const shared = sharedOption(command, cmdOpts, 'workflow');
      const workflowFlag = typeof shared === 'string' ? shared : undefined;
      if (workflowFlag !== undefined) opts.workflowId = workflowFlag;
      const result = await runSnapshotReview(opts);
      await finishWorkflowCommand('snapshot.review', result, globalOpts);
    });

  snapshot
    .command('check')
    .description('Compare current screenshots against baselines (exit codes below)')
    .addHelpText('after', SNAPSHOT_CHECK_HELP)
    .option('--feature <name>', 'only check snapshots whose name contains <name>')
    .option('--viewport <name>', 'only check this viewport')
    .option('--threshold <percent>', 'pixel diff threshold percent (default 0.1)', (v) => {
      const n = Number.parseFloat(v);
      // Number.parseFloat('abc') is NaN, and typeof NaN === 'number', so a
      // bad value would slip through and make `pct < NaN` always false —
      // flagging EVERY diff as a regression. Reject it cleanly instead.
      if (!Number.isFinite(n) || n < 0) {
        throw new InvalidArgumentError('threshold must be a non-negative number (percent).');
      }
      return n;
    })
    .option('--no-classify', 'skip LLM classification of diffs')
    .action(async (cmdOpts: Record<string, unknown>, command) => {
      const { runSnapshotCheck } = await import('./commands/snapshot.js');
      const globalOpts = globalOptsOf(command);
      const opts: Parameters<typeof runSnapshotCheck>[0] = {
        // Commander turns --no-classify into `classify: false`.
        noClassify: cmdOpts['classify'] === false,
        ...commandIo(globalOpts),
        configSelection: configSelection(globalOpts),
      };
      if (typeof cmdOpts['feature'] === 'string') opts.feature = cmdOpts['feature'];
      if (typeof cmdOpts['viewport'] === 'string') opts.viewport = cmdOpts['viewport'];
      if (typeof cmdOpts['threshold'] === 'number') opts.thresholdPct = cmdOpts['threshold'];
      const result = await runSnapshotCheck(opts);
      await finishWorkflowCommand('snapshot.check', result, globalOpts);
    });

  program
    .command('explore <url>')
    .description(
      'Generate an exploration charter and unverified hypotheses for a URL from one page snapshot (no browser session is run)',
    )
    .option('--duration <seconds>', 'time budget in seconds (min 60, default 600)', intArg(1))
    .option('--focus <text>', 'optional natural-language focus hint')
    .option('--charter-only', 'generate charter and stop; no hypotheses, no defects')
    .option(
      '--file-hypotheses',
      'file each unverified hypothesis as a defect on the stdout target, marked as a hypothesis (off by default)',
    )
    .option('--no-defects', 'never file hypotheses as defects (overrides --file-hypotheses)')
    .addOption(
      new Option('--defect-target <target>', 'where to file defects').choices([
        'stdout',
        'github',
        'jira',
      ]),
    )
    .option('--defect-repo <repo>', 'github repo (owner/repo) when --defect-target=github')
    .option('--defect-project <project>', 'jira project key when --defect-target=jira')
    .action(async (url: string, cmdOpts: Record<string, unknown>, command) => {
      const { runExplore } = await import('./commands/explore.js');
      const globalOpts = command.parent?.opts() ?? {};
      const opts: Parameters<typeof runExplore>[0] = {
        url,
        // Commander turns --no-defects into `defects: false`.
        noDefects: cmdOpts['defects'] === false,
        charterOnly: Boolean(cmdOpts['charterOnly']),
        fileHypotheses: cmdOpts['fileHypotheses'] === true,
        ...commandIo(globalOpts),
        configSelection: configSelection(globalOpts),
      };
      if (typeof cmdOpts['duration'] === 'number') opts.duration = cmdOpts['duration'];
      if (typeof cmdOpts['focus'] === 'string') opts.focus = cmdOpts['focus'];
      if (
        cmdOpts['defectTarget'] === 'stdout' ||
        cmdOpts['defectTarget'] === 'github' ||
        cmdOpts['defectTarget'] === 'jira'
      ) {
        opts.defectTarget = cmdOpts['defectTarget'];
      }
      if (typeof cmdOpts['defectRepo'] === 'string') opts.defectRepo = cmdOpts['defectRepo'];
      if (typeof cmdOpts['defectProject'] === 'string')
        opts.defectProject = cmdOpts['defectProject'];
      if (
        globalOpts['mode'] === 'LITE' ||
        globalOpts['mode'] === 'FULL' ||
        globalOpts['mode'] === 'TRUST'
      ) {
        opts.mode = globalOpts['mode'];
      }
      const cancel = cancelOnSigint();
      opts.cancelSignal = cancel.signal;
      let result;
      try {
        result = await runExplore(opts);
      } finally {
        cancel.dispose();
      }
      await finishWorkflowCommand('explore', result, globalOpts);
    });

  program
    .command('a11y <url>')
    .description('Run a deterministic axe-core accessibility scan + triage against a URL')
    .addOption(
      new Option('--wcag-level <level>', 'WCAG conformance target (default AA)').choices([
        'A',
        'AA',
        'AAA',
      ]),
    )
    .option('--tags <list>', 'comma-separated axe tags (overrides --wcag-level mapping)')
    .option('--no-defects', 'skip filing defects for triaged violations')
    .addOption(
      new Option('--defect-target <target>', 'where to file defects').choices([
        'stdout',
        'github',
        'jira',
      ]),
    )
    .option('--defect-repo <repo>', 'github repo (owner/repo) when --defect-target=github')
    .option('--defect-project <project>', 'jira project key when --defect-target=jira')
    .action(async (url: string, cmdOpts: Record<string, unknown>, command) => {
      const { runA11y } = await import('./commands/a11y.js');
      const globalOpts = command.parent?.opts() ?? {};
      const opts: Parameters<typeof runA11y>[0] = {
        url,
        noDefects: cmdOpts['defects'] === false,
        ...commandIo(globalOpts),
        configSelection: configSelection(globalOpts),
      };
      if (
        cmdOpts['wcagLevel'] === 'A' ||
        cmdOpts['wcagLevel'] === 'AA' ||
        cmdOpts['wcagLevel'] === 'AAA'
      ) {
        opts.wcagLevel = cmdOpts['wcagLevel'];
      }
      if (typeof cmdOpts['tags'] === 'string') {
        opts.tags = cmdOpts['tags']
          .split(',')
          .map((t) => t.trim())
          .filter((t) => t.length > 0);
      }
      if (
        cmdOpts['defectTarget'] === 'stdout' ||
        cmdOpts['defectTarget'] === 'github' ||
        cmdOpts['defectTarget'] === 'jira'
      ) {
        opts.defectTarget = cmdOpts['defectTarget'];
      }
      if (typeof cmdOpts['defectRepo'] === 'string') opts.defectRepo = cmdOpts['defectRepo'];
      if (typeof cmdOpts['defectProject'] === 'string')
        opts.defectProject = cmdOpts['defectProject'];
      if (
        globalOpts['mode'] === 'LITE' ||
        globalOpts['mode'] === 'FULL' ||
        globalOpts['mode'] === 'TRUST'
      ) {
        opts.mode = globalOpts['mode'];
      }
      const cancel = cancelOnSigint();
      opts.cancelSignal = cancel.signal;
      let result;
      try {
        result = await runA11y(opts);
      } finally {
        cancel.dispose();
      }
      await finishWorkflowCommand('a11y', result, globalOpts);
    });

  // ── qaira mcp <verb> [args…] ──────────────────────────────────
  // Per CLI Commands §10. Five subcommands sharing one runMcp entry
  // point — keeps Commander wiring tight; mcp.ts handles dispatch.
  const mcpGroup = program
    .command('mcp')
    .description('Manage MCP servers (list/add/remove/enable/disable/test)');

  async function runMcpVerb(
    verb: McpVerb,
    cmdOpts: Record<string, unknown>,
    command: {
      parent?: {
        parent?: { opts: () => Record<string, unknown> };
        opts: () => Record<string, unknown>;
      };
    },
    extras: { name?: string; commandOrUrl?: string },
  ): Promise<void> {
    const { runMcp } = await import('./commands/mcp.js');
    const globalOpts = globalOptsOf(command);
    const opts: Parameters<typeof runMcp>[0] = {
      verb,
      ...commandIo(globalOpts),
    };
    if (extras.name !== undefined) opts.name = extras.name;
    if (extras.commandOrUrl !== undefined) opts.commandOrUrl = extras.commandOrUrl;
    if (cmdOpts['type'] === 'stdio' || cmdOpts['type'] === 'http' || cmdOpts['type'] === 'sse') {
      opts.type = cmdOpts['type'];
    }
    if (Array.isArray(cmdOpts['arg'])) {
      opts.args = (cmdOpts['arg'] as unknown[]).filter((s): s is string => typeof s === 'string');
    }
    if (Array.isArray(cmdOpts['allowTool'])) {
      opts.allowTools = (cmdOpts['allowTool'] as unknown[]).filter(
        (s): s is string => typeof s === 'string',
      );
    }
    if (Array.isArray(cmdOpts['env'])) {
      const env: Record<string, string> = {};
      for (const pair of cmdOpts['env'] as unknown[]) {
        if (typeof pair !== 'string') continue;
        const eq = pair.indexOf('=');
        // A malformed pair used to be dropped silently (live test).
        if (eq <= 0) {
          finishCommand(
            `mcp.${verb}`,
            {
              exitCode: ExitCode.USER_ERROR,
              error: {
                code: 'qaira.mcp.invalid_env',
                message: `--env "${pair}" is not KEY=VALUE (use --env NAME='$NAME' for a secret).`,
              },
            },
            globalOpts,
          );
        }
        env[pair.slice(0, eq)] = pair.slice(eq + 1);
      }
      opts.env = env;
    }
    if (cmdOpts['enabled'] === false) opts.enabled = false;
    if (cmdOpts['replace'] === true) opts.replace = true;
    return runMcp(opts).then((result) => {
      finishCommand(`mcp.${verb}`, result, globalOpts);
    });
  }

  mcpGroup
    .command('list')
    .description('Show every registered MCP server')
    .action((cmdOpts: Record<string, unknown>, command) => {
      return runMcpVerb('list', cmdOpts, command, {});
    });

  mcpGroup
    .command('add <name> <command>')
    .description('Register an MCP stdio server command')
    .addOption(
      new Option('--type <type>', 'transport (HTTP/SSE are not yet supported)')
        .choices(['stdio', 'http', 'sse'])
        .default('stdio'),
    )
    .option(
      '--arg <arg>',
      'stdio command-line arg (repeatable)',
      (v: string, prev: string[] = []) => [...prev, v],
    )
    .option(
      '--env <KEY=VALUE>',
      'stdio environment variable (repeatable)',
      (v: string, prev: string[] = []) => [...prev, v],
    )
    .option('--enabled <bool>', 'initial state (default true)', (v) => v !== 'false')
    .option(
      '--allow-tool <tool>',
      "a tool the agent's call_mcp_tool may call on this server (repeatable; default none)",
      (v: string, prev: string[] = []) => [...prev, v],
    )
    .option('--replace', 'overwrite an existing server registered under the same name')
    .action((name: string, commandOrUrl: string, cmdOpts: Record<string, unknown>, command) => {
      return runMcpVerb('add', cmdOpts, command, { name, commandOrUrl });
    });

  mcpGroup
    .command('remove <name>')
    .description('Unregister a server')
    .action((name: string, cmdOpts: Record<string, unknown>, command) => {
      return runMcpVerb('remove', cmdOpts, command, { name });
    });

  mcpGroup
    .command('enable <name>')
    .description('Enable a server (toggle enabled=true)')
    .action((name: string, cmdOpts: Record<string, unknown>, command) => {
      return runMcpVerb('enable', cmdOpts, command, { name });
    });

  mcpGroup
    .command('disable <name>')
    .description('Disable a server (toggle enabled=false)')
    .action((name: string, cmdOpts: Record<string, unknown>, command) => {
      return runMcpVerb('disable', cmdOpts, command, { name });
    });

  mcpGroup
    .command('test <name>')
    .description('Open a connection, list tools, close. Reports errors.')
    .action((name: string, cmdOpts: Record<string, unknown>, command) => {
      return runMcpVerb('test', cmdOpts, command, { name });
    });

  // ── qaira config <verb> [args…] ──────────────────────────────────
  // Per CLI Commands §11.
  const configGroup = program
    .command('config')
    .description('Read, validate, explain, compare, or write Qaira config values');

  async function runConfigVerb(
    verb: ConfigVerb,
    _cmdOpts: Record<string, unknown>,
    command: {
      parent?: {
        parent?: { opts: () => Record<string, unknown> };
        opts: () => Record<string, unknown>;
      };
    },
    extras: { key?: string; value?: string; write?: boolean; againstProfile?: string },
  ): Promise<void> {
    const { runConfig } = await import('./commands/config.js');
    const globalOpts = globalOptsOf(command);
    const opts: Parameters<typeof runConfig>[0] = {
      verb,
      ...commandIo(globalOpts),
      configSelection: configSelection(globalOpts),
    };
    if (globalOpts['nonInteractive'] === true) opts.nonInteractive = true;
    if (extras.key !== undefined) opts.key = extras.key;
    if (extras.value !== undefined) opts.value = extras.value;
    if (extras.write !== undefined) opts.write = extras.write;
    if (extras.againstProfile !== undefined) opts.againstProfile = extras.againstProfile;
    return runConfig(opts).then((result) => {
      finishCommand(`config.${verb}`, result, globalOpts);
    });
  }

  configGroup
    .command('get [key]')
    .description(
      'Print the RAW on-disk value (no defaults; one key or whole file) — vs `show` which applies defaults',
    )
    .action((key: string | undefined, cmdOpts: Record<string, unknown>, command) => {
      return runConfigVerb('get', cmdOpts, command, key !== undefined ? { key } : {});
    });

  configGroup
    .command('set <key> <value>')
    .description('Set a value (validates against schema before writing)')
    // Commander reads any "-…" token as an option, so `config set key -5` failed with
    // "unknown option '-5'" (defect 9c). Let unknown tokens through and accept only
    // negative numbers among them; anything else is still an unknown option.
    .allowUnknownOption()
    .addHelpText(
      'after',
      '\nNegative numbers are values: qaira config set <key> -5 (or: qaira config set <key> -- -5).\n',
    )
    .action((key: string, value: string, cmdOpts: Record<string, unknown>, command) => {
      const root = command.parent?.parent;
      const afterDoubleDash = root?.rawArgs.includes('--') === true;
      const stray = (command.args as string[]).find(
        (arg) => arg.startsWith('-') && !/^-\d+(\.\d+)?$/.test(arg),
      );
      if (stray !== undefined && !afterDoubleDash) {
        finishCommand(
          'config.set',
          {
            exitCode: ExitCode.USER_ERROR,
            error: { code: 'qaira.cli.unknown_option', message: `unknown option '${stray}'` },
          },
          root?.opts() ?? {},
        );
      }
      return runConfigVerb('set', cmdOpts, command, { key, value });
    });

  configGroup
    .command('edit')
    .description('Open .qaira/config.yaml in $EDITOR; validates on save')
    .action((cmdOpts: Record<string, unknown>, command) => {
      return runConfigVerb('edit', cmdOpts, command, {});
    });

  configGroup
    .command('show')
    .description('Print resolved config (defaults applied)')
    .action((cmdOpts: Record<string, unknown>, command) => {
      return runConfigVerb('show', cmdOpts, command, {});
    });

  configGroup
    .command('validate')
    .description('Validate schema and report unknown, ignored, or conflicting settings')
    .action((cmdOpts: Record<string, unknown>, command) => {
      return runConfigVerb('validate', cmdOpts, command, {});
    });

  configGroup
    .command('explain [key]')
    .description('Explain which configuration layer supplied each resolved value')
    .action((key: string | undefined, cmdOpts: Record<string, unknown>, command) => {
      return runConfigVerb('explain', cmdOpts, command, key !== undefined ? { key } : {});
    });

  configGroup
    .command('diff [key]')
    .description('Compare active config with defaults or a profile; values are redacted')
    .option('--against-profile <name>', 'use this profile as baseline; keep other selected layers')
    .action((key: string | undefined, cmdOpts: Record<string, unknown>, command) => {
      return runConfigVerb('diff', cmdOpts, command, {
        ...(key === undefined ? {} : { key }),
        ...(typeof cmdOpts['againstProfile'] === 'string'
          ? { againstProfile: cmdOpts['againstProfile'] }
          : {}),
      });
    });

  configGroup
    .command('migrate')
    .description('Preview forward-only config migrations; use --write to apply with a backup')
    .option('--write', 'apply the displayed migration plan and create a backup')
    .action((cmdOpts: Record<string, unknown>, command) => {
      return runConfigVerb('migrate', cmdOpts, command, { write: cmdOpts['write'] === true });
    });

  program
    .command('review')
    .description(
      'Review everything waiting for a decision: workflow gates, queued fixes and visual changes',
    )
    .option('--workflow <id>', 'restrict to one workflow id')
    .addOption(
      new Option('--kind <kind>', 'restrict to one kind').choices(['gate', 'heal', 'visual']),
    )
    .option('--list', 'print what is waiting for review and decide nothing')
    .option('--approve <id>', 'approve one item (id from --list)')
    .option('--reject <id>', 'reject one item (id from --list)')
    .option('--reason <text>', 'reason recorded with --approve or --reject')
    .option('--auto-approve', 'approve all pending workflow gates without prompting (CI-friendly)')
    .action(async (cmdOpts: Record<string, unknown>, command) => {
      const { runReview } = await import('./commands/review.js');
      const globalOpts = command.parent?.opts() ?? {};
      const shared = sharedOption(command, cmdOpts, 'workflow');
      const workflowFlag = typeof shared === 'string' ? shared : undefined;
      const opts: Parameters<typeof runReview>[0] = {
        nonInteractive: Boolean(globalOpts['nonInteractive']),
        autoApprove: Boolean(cmdOpts['autoApprove']),
        list: Boolean(cmdOpts['list']),
        ...commandIo(globalOpts),
        configSelection: configSelection(globalOpts),
      };
      if (workflowFlag !== undefined) opts.workflowId = workflowFlag;
      if (typeof cmdOpts['kind'] === 'string') opts.kind = cmdOpts['kind'] as 'gate';
      if (typeof cmdOpts['approve'] === 'string') opts.approve = cmdOpts['approve'];
      if (typeof cmdOpts['reject'] === 'string') opts.reject = cmdOpts['reject'];
      if (typeof cmdOpts['reason'] === 'string') opts.reason = cmdOpts['reason'];
      const result = await runReview(opts);
      await finishWorkflowCommand('review', result, globalOpts);
    });

  program
    .command('history')
    .description(
      'View PAST workflows + audit log (read-only; list / detail / --verify chain / --export)',
    )
    .option('--workflow <id>', 'show single workflow detail')
    .option('--last', 'shortcut for --workflow <most-recent-id>')
    .option('--limit <n>', 'limit row count (default 20)', intArg(1))
    .option('--since <duration>', 'relative time (e.g. 2h, 1d, 30m)')
    // An unknown status used to be ignored silently (live test).
    .addOption(
      new Option('--status <status>', 'filter by workflow status').choices([
        'completed',
        'failed',
        'aborted',
        'blocked',
        'running',
        'abandoned',
        // Stored names, still accepted (defect 7).
        'succeeded',
        'cancelled',
      ]),
    )
    .option(
      '--verify',
      'verify the audit chain, its signed head, append-only triggers, and stored run results',
    )
    .option('--anchor <file>', 'with --verify: also check against an exported anchor file')
    .option(
      '--require-signature',
      'with --verify: fail unless the chain head is signed (audit key) or matches --anchor',
    )
    .option(
      '--export-anchor <file>',
      'write the current chain head (count, hash, signature) to a file to keep elsewhere',
    )
    .option('--export <path>', 'export full audit log as JSONL')
    .option(
      '--abandon <id>',
      'close a workflow no process is running (abandoned) or one waiting for review; it becomes aborted',
    )
    // Not implemented yet: hidden from help rather than advertised (V6-26).
    .addOption(new Option('--suggestions', 'show pending QAIRA.md suggestions').hideHelp())
    .action(async (cmdOpts: Record<string, unknown>, command) => {
      const { runHistory } = await import('./commands/history.js');
      const globalOpts = command.parent?.opts() ?? {};
      const opts: Parameters<typeof runHistory>[0] = {
        verify: Boolean(cmdOpts['verify']),
        suggestions: Boolean(cmdOpts['suggestions']),
        ...commandIo(globalOpts),
      };
      // The root's --workflow shadows this one; see sharedOption.
      const shared = sharedOption(command, cmdOpts, 'workflow');
      const workflowFlag = typeof shared === 'string' ? shared : undefined;
      if (workflowFlag !== undefined) opts.workflowId = workflowFlag;
      if (cmdOpts['last'] === true) opts.last = true;
      if (typeof cmdOpts['limit'] === 'number') opts.limit = cmdOpts['limit'];
      if (typeof cmdOpts['since'] === 'string') opts.since = cmdOpts['since'];
      if (typeof cmdOpts['export'] === 'string') opts.exportPath = cmdOpts['export'];
      if (typeof cmdOpts['exportAnchor'] === 'string') {
        opts.exportAnchorPath = cmdOpts['exportAnchor'];
      }
      if (typeof cmdOpts['anchor'] === 'string') opts.anchorPath = cmdOpts['anchor'];
      if (cmdOpts['requireSignature'] === true) opts.requireSignature = true;
      if (typeof cmdOpts['abandon'] === 'string') opts.abandon = cmdOpts['abandon'];
      // Displayed names (defect 7) plus the stored ones, for older scripts.
      const statuses = [
        'completed',
        'aborted',
        'succeeded',
        'cancelled',
        'failed',
        'blocked',
        'running',
        'abandoned',
      ] as const;
      const status = statuses.find((s) => s === cmdOpts['status']);
      if (status !== undefined) opts.status = status;

      const result = await runHistory(opts);
      finishCommand('history', result, globalOpts);
    });

  const evidence = program
    .command('evidence')
    .description('Export, sign, archive, import, and verify workflow evidence bundles');

  evidence
    .command('export [workflow-id]')
    .description('Export evidence bundle v1 for one workflow')
    // Checked in the action, not with requiredOption: Commander gives the
    // value to the root's --workflow, so the requirement check never saw it.
    .option('--workflow <id>', 'workflow id to export (required)')
    .option('--output <dir>', 'output directory (default .qaira/evidence/<workflow-id>)')
    .action(async (positional: string | undefined, cmdOpts: Record<string, unknown>, command) => {
      const { runEvidence } = await import('./commands/evidence.js');
      const globalOpts = globalOptsOf(command);
      // Positional like pack/import/verify, or --workflow (V6-26).
      const workflow = positional ?? sharedOption(command, cmdOpts, 'workflow');
      if (typeof workflow !== 'string') {
        finishCommand(
          'evidence.export',
          {
            exitCode: ExitCode.USER_ERROR,
            error: {
              code: 'qaira.evidence.workflow_required',
              message: 'a workflow id is required: qaira evidence export <workflow-id>',
            },
          },
          globalOpts,
        );
      }
      const result = await runEvidence({
        verb: 'export',
        workflowId: String(workflow),
        ...(typeof cmdOpts['output'] === 'string' ? { outputDir: cmdOpts['output'] } : {}),
        ...commandIo(globalOpts),
        configSelection: configSelection(globalOpts),
      });
      finishCommand('evidence.export', result, globalOpts);
    });

  evidence
    .command('pack <bundle>')
    .description('Pack a verified evidence directory as a portable POSIX tar.gz archive')
    .requiredOption('--output <archive>', 'new .tar.gz archive path')
    .action(async (bundle: string, cmdOpts: Record<string, unknown>, command) => {
      const { runEvidence } = await import('./commands/evidence.js');
      const globalOpts = globalOptsOf(command);
      const result = await runEvidence({
        verb: 'pack',
        bundleDir: bundle,
        archivePath: String(cmdOpts['output']),
        ...commandIo(globalOpts),
        configSelection: configSelection(globalOpts),
      });
      finishCommand('evidence.pack', result, globalOpts);
    });

  evidence
    .command('import <archive>')
    .description('Atomically extract and verify a POSIX tar.gz evidence archive')
    .requiredOption('--output <dir>', 'new output directory for the imported bundle')
    .action(async (archive: string, cmdOpts: Record<string, unknown>, command) => {
      const { runEvidence } = await import('./commands/evidence.js');
      const globalOpts = globalOptsOf(command);
      const result = await runEvidence({
        verb: 'import',
        archivePath: archive,
        outputDir: String(cmdOpts['output']),
        ...commandIo(globalOpts),
        configSelection: configSelection(globalOpts),
      });
      finishCommand('evidence.import', result, globalOpts);
    });

  evidence
    .command('verify <bundle>')
    .description(
      'Verify manifest integrity, trusted signature, files, artifacts, and audit entries',
    )
    .action(async (bundle: string, _cmdOpts: Record<string, unknown>, command) => {
      const { runEvidence } = await import('./commands/evidence.js');
      const globalOpts = globalOptsOf(command);
      const result = await runEvidence({
        verb: 'verify',
        bundleDir: bundle,
        ...commandIo(globalOpts),
        configSelection: configSelection(globalOpts),
      });
      finishCommand('evidence.verify', result, globalOpts);
    });

  // ── xray: inspect captured network traffic ──────────────────────────
  const xrayGroup = program
    .command('xray')
    .description(
      'Inspect network captured by `run --xray` (read-only: show / diff / baseline / volatility)',
    );

  async function dispatchXray(
    verb: XrayVerb,
    command: {
      parent?: {
        parent?: { opts?: () => Record<string, unknown> };
        opts?: () => Record<string, unknown>;
      };
    },
    extras: { target?: string; target2?: string; sub?: string } = {},
  ): Promise<void> {
    const { runXray } = await import('./commands/xray.js');
    const globalOpts = globalOptsOf(command);
    const opts: Parameters<typeof runXray>[0] = {
      verb,
      ...commandIo(globalOpts),
    };
    if (extras.target !== undefined) opts.target = extras.target;
    if (extras.target2 !== undefined) opts.target2 = extras.target2;
    if (extras.sub !== undefined) opts.sub = extras.sub;
    return runXray(opts).then((result) => {
      const suffix = extras.sub === undefined ? verb : `${verb}.${extras.sub}`;
      finishCommand(`xray.${suffix}`, result, globalOpts);
    });
  }

  xrayGroup
    .command('show [target]')
    .description('Show the per-step causal graph of a run or workflow')
    .action((target: string | undefined, _cmdOpts: Record<string, unknown>, command) => {
      return dispatchXray('show', command, target !== undefined ? { target } : {});
    });

  xrayGroup
    .command('diff <runA> [runB]')
    .description('Diff a run against another run, or against its baseline')
    .action((runA: string, runB: string | undefined, _cmdOpts, command) => {
      return dispatchXray('diff', command, {
        target: runA,
        ...(runB !== undefined ? { target2: runB } : {}),
      });
    });

  const baselineGroup = xrayGroup
    .command('baseline')
    .description('Pin or clear a capture baseline');
  baselineGroup
    .command('set <runId>')
    .description('Pin a run as the baseline for its (test, browser)')
    .action((runId: string, _cmdOpts: Record<string, unknown>, command) => {
      return dispatchXray('baseline', command, { sub: 'set', target: runId });
    });
  baselineGroup
    .command('clear <runId>')
    .description("Clear a (test, browser)'s pinned baseline")
    .action((runId: string, _cmdOpts: Record<string, unknown>, command) => {
      return dispatchXray('baseline', command, { sub: 'clear', target: runId });
    });

  const volatilityGroup = xrayGroup
    .command('volatility')
    .description('Show or reset learned field volatility');
  volatilityGroup
    .command('show <testId>')
    .description('Show the learned volatility contract for a test')
    .action((testId: string, _cmdOpts: Record<string, unknown>, command) => {
      return dispatchXray('volatility', command, { sub: 'show', target: testId });
    });
  volatilityGroup
    .command('reset [testId]')
    .description('Reset learned volatility (all tests, or one)')
    .action((testId: string | undefined, _cmdOpts: Record<string, unknown>, command) => {
      return dispatchXray('volatility', command, {
        sub: 'reset',
        ...(testId !== undefined ? { target: testId } : {}),
      });
    });

  return program;
}

export function formatDoctor(checks: DoctorCheck[]): string {
  const lines: string[] = ['Qaira doctor', ''];
  for (const c of checks) {
    const glyph =
      c.status === 'ok' ? '✓' : c.status === 'warn' ? '⚠' : c.status === 'skip' ? '○' : '✗';
    const label = c.subject === undefined ? c.name : `${c.name} (${c.subject})`;
    lines.push(`${glyph} ${label}: ${c.detail}`);
    if (c.remediation !== undefined) {
      lines.push(`  Remediation: ${c.remediation}`);
    }
    if (c.fix !== undefined) {
      lines.push(`  Safe fix: ${c.fix.description}`);
      lines.push(`  Preview: ${c.fix.previewCommand}`);
    }
  }
  const failed = checks.some((c) => c.status === 'fail');
  const warned = checks.filter((c) => c.status === 'warn').length;
  lines.push('');
  if (failed) {
    lines.push('Some checks failed. See details above.');
  } else if (warned > 0) {
    // Don't claim "All systems go" while a warning is active — the most
    // common warn is "ANTHROPIC_API_KEY not set", and a user who just
    // ran doctor and saw "all good" would then hit a 401 on `qaira test`
    // and lose trust in the diagnostic.
    lines.push(
      `Setup complete with ${warned} warning${warned === 1 ? '' : 's'} — review above before running LLM-backed commands.`,
    );
  } else {
    lines.push('All systems go.');
  }
  return lines.join('\n');
}

export function formatDoctorFixes(fixes: DoctorFixAction[]): string {
  if (fixes.length === 0) return 'Safe fixes: none needed or available.';
  const lines = ['Safe fixes:'];
  for (const fix of fixes) {
    const glyph = fix.status === 'applied' ? '✓' : fix.status === 'not-needed' ? '○' : '✗';
    lines.push(`${glyph} ${fix.id}: ${fix.detail}`);
  }
  return lines.join('\n');
}

// Bin entry: only run the program when invoked as a script, not when imported
// for tests.
//
// When installed globally, npm puts a symlink at node_modules/.bin/qaira
// pointing at this file. `process.argv[1]` is then the SYMLINK path while
// `import.meta.url` is the REAL file — so a plain path comparison fails and
// the CLI silently does nothing. Resolve both through realpathSync so the
// symlink and its target compare equal. Fall back to a basename match for
// edge cases where realpath can't resolve (e.g. a dangling shim).
const invokedAsScript = (() => {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  const thisFile = fileURLToPath(import.meta.url);
  const realOf = (p: string): string => {
    try {
      return realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  if (realOf(argv1) === realOf(thisFile)) return true;
  // Last-resort: a global bin shim named `qaira[.js]` invoking this bundle.
  const invokedName = path.basename(argv1).replace(/\.(js|mjs|cjs)$/, '');
  return invokedName === 'qaira';
})();

if (invokedAsScript) {
  // Suppress Node's DEP0190 noise (one warning per spawn-with-shell:true)
  // — see runtime/internal/resolve-shim.ts for the rationale and the
  // safety analysis. Genuine warnings still print on stderr.
  installDeprecationWarningFilter();
  // Node older than 22.13 has no unflagged node:sqlite; loading the runtime
  // would crash with "No such built-in module". Say so plainly (defect 5).
  // --version / --help still work.
  const infoOnly = process.argv
    .slice(2)
    .every((a) => a === '--version' || a === '-V' || a === '--help' || a === '-h');
  if (!infoOnly && !meetsMinimumNode(process.versions.node)) {
    process.stderr.write(unsupportedNodeMessage(process.versions.node));
    process.exit(ExitCode.TOOL_ERROR);
  }
  // --debug presence is detected pre-parse so unhandled errors during
  // parse itself can render with the right stack visibility.
  const debugFlag = process.argv.includes('--debug');
  // Writes to a pipe are asynchronous on POSIX, and every command ends with
  // process.exit(): output past the pipe buffer (64 KiB) was dropped, leaving
  // truncated JSON with exit 0 (Qaira-005). Blocking writes complete first.
  for (const stream of [process.stdout, process.stderr]) {
    (
      stream as unknown as { _handle?: { setBlocking?: (blocking: boolean) => void } }
    )._handle?.setBlocking?.(true);
  }
  const mode = outputModeFromArgv(process.argv);
  const program = buildProgram();
  if (mode !== undefined) applyMachineMode(program);
  program.parseAsync(process.argv).catch(async (err: Error) => {
    if (mode !== undefined) {
      const commanderError = err instanceof CommanderError;
      const code = machineErrorCode(err);
      const message = err.message.replace(/^error:\s*/i, '');
      const result = {
        exitCode: commanderError
          ? ExitCode.USER_ERROR
          : isLlmFailure(err)
            ? ExitCode.LLM_ERROR
            : ExitCode.INTERNAL,
        error: { code, message },
      };
      process.stdout.write(serializeCliOutput('cli', result, mode));
      process.exit(result.exitCode);
    }
    const { formatQairaError } = await import('@qaira/shared');
    // formatQairaError handles BOTH QairaError subclasses AND ad-hoc
    // `*Error extends Error` classes that carry a `code` field
    // (PageCaptureError, McpError, SnapshotCaptureError, …).
    // Anything else falls back to a generic qaira.cli.crash render.
    process.stderr.write(formatQairaError(err, { debug: debugFlag }));
    // A key, timeout or rate-limit failure is an LLM error, never a Qaira bug
    // (defect 4, live test H1).
    process.exit(isLlmFailure(err) ? ExitCode.LLM_ERROR : ExitCode.INTERNAL);
  });
}
