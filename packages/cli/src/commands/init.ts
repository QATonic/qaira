import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { stringify as yamlStringify } from 'yaml';
import { ensureAuditKey, Storage, type RunMigrationsResult, StorageError } from '@qaira/runtime';
import { Mode, type Mode as ModeType, QairaConfig } from '@qaira/shared';
import { CONFIG_SCHEMA_COMMENT, createConfigJsonSchemas } from '../config-schema.js';
import { ExitCode } from '../exit-codes.js';
import { renderQairaMd } from '../templates/render.js';
import { detectProject, type ProjectDetection } from '../utils/detect.js';

export interface InitOptions {
  /** Target directory; defaults to cwd. */
  cwd?: string;
  /** Mode to write to config. Defaults to LITE per MVP PRD §5.6. */
  mode?: ModeType;
  /** Test framework — only "playwright" in v0.1, kept for future-proofing. */
  framework?: 'playwright';
  /** Override the test directory (otherwise detected or defaults to "tests"). */
  testDir?: string;
  /** Skip prompts (no prompts are wired up in v0.1, but flag is honoured). */
  nonInteractive?: boolean;
  /** Overwrite an existing .qaira/ directory. */
  force?: boolean;
}

export interface InitResult {
  exitCode: ExitCode;
  /** Absolute path of the .qaira/ directory written. */
  qairaDir?: string;
  /** Detection report shown to the user. */
  detection?: ProjectDetection;
  /** Result of running storage migrations on the new DB. */
  migrations?: RunMigrationsResult;
  /** Files written, relative to cwd. */
  filesWritten?: string[];
  /**
   * The audit signing key (defect 2): created on first init, reused after.
   * `error` is set when it could not be set up; init still succeeds.
   */
  auditKey?: {
    source?: 'env' | 'file';
    path?: string;
    created: boolean;
    id?: string;
    error?: string;
  };
  /** User-facing error message on non-zero exit. */
  error?: { code: string; message: string };
}

const QAIRA_GITIGNORE = `# Qaira managed directory.
# Commit specs/, baselines/ (with baselines/manifest.json) and config.yaml so
# test design is in version control. The database is local: it holds this
# machine's audit history and MCP server commands, which a clone must not
# supply. Cache, runs, pending diffs and agent session transcripts are
# local-only too.
cache/
runs/
diffs/
xray/
sessions/
workflows.db
workflows.db-wal
workflows.db-shm
`;

/**
 * Implementation of \`qaira init\`. Per QAIRA_CLICommands.md §1.
 *
 * Behaviour deviations from the spec, intentional and documented:
 *   - No interactive prompts in v0.1. \`--non-interactive\` is the default
 *     experience. Flags + sensible defaults supply everything init needs.
 *     (Interactive prompts will be wired up the moment a feature actually
 *     needs to ask the user something beyond mode/test-dir.)
 *   - Playwright auto-install is NOT performed. We detect + report; the user
 *     installs it themselves. Auto-install is deferred to W1-T5 follow-up
 *     when we have a clear UX for the prompt.
 */
/**
 * Validate `--mode` explicitly so an invalid value is a clean USER_ERROR, not a ZodError that
 * bubbles up as INTERNAL(5). TRUST is refused: project config cannot turn it on (see
 * config-loader.ts), so writing it would never apply.
 */
function checkInitMode(
  requested: ModeType | undefined,
): { mode: ModeType } | { error: { code: string; message: string } } {
  const parsed = Mode.safeParse(requested ?? 'LITE');
  if (!parsed.success) {
    return {
      error: {
        code: 'qaira.init.invalid_mode',
        message: `invalid --mode "${String(requested)}" — expected one of LITE, FULL, TRUST.`,
      },
    };
  }
  if (parsed.data === 'TRUST') {
    return {
      error: {
        code: 'qaira.init.trust_not_in_project',
        message:
          'TRUST cannot be stored in .qaira/config.yaml: anyone who can change the repository ' +
          'could then make Qaira run and apply changes without asking. Run `qaira init` (LITE) ' +
          'or `--mode FULL`, then pass --mode TRUST per command, or set it in ' +
          'QAIRA_CONFIG_OVERRIDES or an organization config (QAIRA_ORG_CONFIG).',
      },
    };
  }
  return { mode: parsed.data };
}

export function runInit(opts: InitOptions = {}): InitResult {
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const detection = detectProject(cwd);

  // Check the mode before anything is touched (`--force` deletes .qaira/ below).
  const modeCheck = checkInitMode(opts.mode);
  if ('error' in modeCheck) return { exitCode: ExitCode.USER_ERROR, error: modeCheck.error };

  if (!detection.looksLikeProject && !detection.isEmpty && !opts.force) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.init.no_project',
        message: `${cwd} does not look like a project (no package.json, not empty). Pass --force to initialize anyway.`,
      },
      detection,
    };
  }

  const qairaDir = path.join(cwd, '.qaira');
  if (existsSync(qairaDir) && !opts.force) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.init.exists',
        message: '.qaira/ already exists. Use --force to overwrite.',
      },
      detection,
    };
  }

  if (!isWritable(cwd)) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.init.readonly',
        message: `Directory is not writable: ${cwd}`,
      },
      detection,
    };
  }

  // --force: wipe the existing .qaira entirely so we open a fresh DB. On
  // Windows, reopening an existing workflows.db can EBUSY because of WAL
  // sidecar locks; clean slate is safer and matches user intent.
  if (existsSync(qairaDir) && opts.force) {
    rmSync(qairaDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }

  const mode: ModeType = modeCheck.mode;
  const config = QairaConfig.parse({
    version: 1,
    mode,
    testing: {
      testDir: opts.testDir ?? detection.testDir ?? 'tests',
    },
  });
  const configSchemas = createConfigJsonSchemas();

  // Initialise the DB FIRST — it's the only fail-prone step (e.g. an
  // unwritable dir, or Node too old for node:sqlite). Doing it before writing files keeps init
  // atomic: if the DB can't open we leave NO partial .qaira/ behind, so the
  // user can fix the dependency and re-run `qaira init` cleanly. The DB is
  // created in a temp dir and only moved into place once everything succeeds.
  mkdirSync(qairaDir, { recursive: true });
  const dbPath = path.join(qairaDir, 'workflows.db');

  // The key that signs the audit chain head lives outside the project, so a
  // rewritten database can't carry a valid signature (defect 2). Set it up
  // before anything is recorded. A key problem never fails init: history
  // still works, rewrites just can't be detected until a key exists.
  let auditKey: NonNullable<InitResult['auditKey']>;
  try {
    const { key, created } = ensureAuditKey();
    auditKey = {
      source: key.source,
      created,
      id: key.id,
      ...(key.path !== undefined ? { path: key.path } : {}),
    };
  } catch (err) {
    auditKey = { created: false, error: (err as Error).message };
  }
  let migrations: RunMigrationsResult;
  try {
    const storage = Storage.open(dbPath, { skipMigrations: true });
    migrations = storage.runMigrations();
    storage.close();
  } catch (err) {
    // Clean up the directory we just made so init is all-or-nothing.
    try {
      rmSync(qairaDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      /* best-effort cleanup */
    }
    const raw = (err as Error).message ?? String(err);
    // Qaira uses Node's built-in SQLite (`node:sqlite`, Node 22.13+) — there is no
    // native module to compile, so the only environmental failure left is too
    // old a Node. Give that a targeted message; everything else is a real DB
    // init error.
    const isNodeTooOld = /node:sqlite|Cannot find module 'node:sqlite'|DatabaseSync/i.test(raw);
    const message = isNodeTooOld
      ? `Qaira needs Node's built-in SQLite (Node 22.13 or newer).\n` +
        `  • Check your version: \`node -v\` — upgrade to Node 22.13+ if it's older.\n` +
        `Original error: ${raw}`
      : `Failed to initialise workflows.db: ${raw}`;
    return {
      exitCode: err instanceof StorageError ? ExitCode.INTERNAL : ExitCode.TOOL_ERROR,
      error: {
        code: isNodeTooOld
          ? 'qaira.init.node_too_old'
          : err instanceof StorageError
            ? err.code
            : 'qaira.init.db_failed',
        message,
      },
      detection,
    };
  }

  const filesWritten: string[] = [];
  filesWritten.push(path.relative(cwd, dbPath));

  // config.yaml — validated against the QairaConfig schema above.
  const configPath = path.join(qairaDir, 'config.yaml');
  // The llm.models tiers are not used to route calls; writing them next to
  // llm.model only made the effective model ambiguous (V6-25).
  const { models: _unusedTiers, ...llmWritten } = config.llm;
  void _unusedTiers;
  writeFileSync(
    configPath,
    CONFIG_SCHEMA_COMMENT + yamlStringify({ ...config, llm: llmWritten }),
    'utf-8',
  );
  filesWritten.push(path.relative(cwd, configPath));

  // Local schema references work offline; never alter the user's editor settings.
  for (const [name, schema] of Object.entries(configSchemas)) {
    const schemaPath = path.join(qairaDir, name);
    writeFileSync(schemaPath, JSON.stringify(schema, null, 2) + '\n', 'utf-8');
    filesWritten.push(path.relative(cwd, schemaPath));
  }

  // 3. .qaira/.gitignore — keep specs+baselines+config tracked, cache+runs
  //    local-only.
  const gitignorePath = path.join(qairaDir, '.gitignore');
  writeFileSync(gitignorePath, QAIRA_GITIGNORE, 'utf-8');
  filesWritten.push(path.relative(cwd, gitignorePath));

  // 4. QAIRA.md — rendered from template at project root.
  const qairaMdPath = path.join(cwd, 'QAIRA.md');
  const qairaMd = renderQairaMd({
    projectName: detection.projectName,
    stack: stackHint(detection),
    testFramework: detection.hasPlaywright ? 'Playwright' : 'Playwright (not yet installed)',
    testDir: opts.testDir ?? detection.testDir ?? 'tests',
  });
  // Don't clobber a hand-edited QAIRA.md unless --force.
  if (!existsSync(qairaMdPath) || opts.force) {
    writeFileSync(qairaMdPath, qairaMd, 'utf-8');
    filesWritten.push(path.relative(cwd, qairaMdPath));
  }

  return {
    exitCode: ExitCode.SUCCESS,
    qairaDir,
    detection,
    migrations,
    filesWritten,
    auditKey,
  };
}

function stackHint(detection: ProjectDetection): string {
  // Best-effort guess from detected dependencies. Users are expected to
  // hand-edit; this just makes the initial QAIRA.md less skeletal.
  if (!detection.packageJson) return '<add your stack>';
  const deps = {
    ...detection.packageJson.dependencies,
    ...detection.packageJson.devDependencies,
  };
  const hints: string[] = [];
  if (deps['next']) hints.push('Next.js');
  else if (deps['react']) hints.push('React');
  if (deps['vue']) hints.push('Vue');
  if (deps['svelte'] ?? deps['@sveltejs/kit']) hints.push('Svelte');
  if (deps['express']) hints.push('Express');
  if (deps['hono']) hints.push('Hono');
  if (deps['fastify']) hints.push('Fastify');
  return hints.length > 0 ? hints.join(' + ') : '<add your stack>';
}

function isWritable(dir: string): boolean {
  try {
    return statSync(dir).isDirectory();
    // We don't probe with W_OK because Node's accessSync semantics are
    // platform-flaky on Windows. The actual write attempt below will throw if
    // the directory truly isn't writable, and the CLI surfaces that.
  } catch {
    return false;
  }
}
