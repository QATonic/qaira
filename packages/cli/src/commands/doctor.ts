import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { type McpServerConfig } from '@qaira/shared';
import {
  ABANDONED_AFTER_MS,
  AuditLogger,
  DEFAULT_MIGRATIONS_DIR,
  inspectMigrations,
  inspectEvidenceSigningKeyPair,
  inspectProjectFixtures,
  McpClient,
  McpError,
  McpServersRepository,
  checkStorageState,
  readProviderApiKey,
  resolveEnvReferences,
  Storage,
  StorageError,
  snapshotEnv,
  verifyProviderKey,
  verifyProviderModel,
  defaultModelFor,
  isAbandoned,
  WorkflowsRepository,
  type EnvSnapshot,
  type ProviderFetch,
} from '@qaira/runtime';
import { loadQairaConfig, type ConfigSelection, type LoadedConfig } from '../config-loader.js';
import {
  applyConfigMigration,
  planConfigMigration,
  type ConfigMigrationOperation,
} from '../config-migrations.js';
import { ExitCode } from '../exit-codes.js';
import { MIN_NODE_VERSION, meetsMinimumNode } from '../node-version.js';
import { detectProject } from '../utils/detect.js';
import { getQairaVersion } from '../version.js';

export interface DoctorOptions {
  cwd?: string;
  /** Restrict checks and exit status to one stable diagnostic category. */
  category?: DoctorCategory;
  /**
   * When true, skip the regular health checks and instead emit the
   * runtime's env-snapshot — exactly the env-vars Qaira reads from
   * the environment, with values redacted to {present, length}.
   * Useful for beta-user friction reports.
   */
  env?: boolean;
  /** Shared layered-configuration selectors supplied by the CLI. */
  configSelection?: ConfigSelection;
  /** Skip the live API key check (no network call to the provider). */
  offline?: boolean;
  /**
   * Test seam: whether a package resolves from the project. Defaults to Node
   * resolution, which also finds packages in parent folders (as a run would).
   */
  isPackageInstalled?: (cwd: string, pkg: string) => boolean;
  /** Replaces `git ls-files` (tests): the tracked paths, or null outside a repository. */
  gitLsFiles?: (cwd: string, file: string) => string | null;
}

export interface DoctorEnvResult {
  exitCode: ExitCode;
  envSnapshot: EnvSnapshot;
}

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'skip';

export const DOCTOR_CATEGORIES = [
  'system',
  'project',
  'storage',
  'config',
  'provider',
  'runner',
  'integration',
  'security',
] as const;

export type DoctorCategory = (typeof DOCTOR_CATEGORIES)[number];
export type DoctorSeverity = 'info' | 'warning' | 'error';

export interface DoctorCheck {
  id: string;
  name: string;
  /** Optional instance key for repeated checks such as one check per MCP server. */
  subject?: string;
  category: DoctorCategory;
  severity: DoctorSeverity;
  status: CheckStatus;
  detail: string;
  remediation?: string;
  /** Present only when Doctor has a deterministic local fix on its hard allowlist. */
  fix?: DoctorFixDescriptor;
  /** Provider request id from the live API key check, for support (--json). */
  requestId?: string;
}

type DoctorCheckInput = Pick<DoctorCheck, 'name' | 'status' | 'detail'> & {
  id?: string;
  category?: DoctorCategory;
  subject?: string;
  remediation?: string;
  fix?: DoctorFixDescriptor;
};

export interface DoctorResult {
  exitCode: ExitCode;
  checks: DoctorCheck[];
}

export interface DoctorFixDescriptor {
  id: 'qaira.doctor.fix.config_migration';
  safety: 'safe-local';
  description: string;
  previewCommand: string;
  operationCount: number;
}

export interface DoctorFixAction {
  id: DoctorFixDescriptor['id'];
  checkId: 'qaira.doctor.config.schema';
  status: 'applied' | 'not-needed' | 'failed';
  detail: string;
  operations: ConfigMigrationOperation[];
  backupPath?: string;
}

export interface DoctorFixResult extends DoctorResult {
  fixes: DoctorFixAction[];
}

export interface DoctorDeepDependencies {
  probeMcpServer?: (server: McpServerConfig, timeoutMs: number) => Promise<number>;
}

export interface DoctorDeepOptions extends DoctorOptions {
  /** Per-server MCP handshake and tool-discovery timeout. */
  timeoutMs?: number;
}

export interface DoctorProbeOutcome {
  status: CheckStatus;
  detail: string;
  remediation?: string;
}

export { MIN_NODE_VERSION, meetsMinimumNode };
const DEFAULT_DEEP_TIMEOUT_MS = 10_000;

export function isDoctorCategory(value: unknown): value is DoctorCategory {
  return typeof value === 'string' && (DOCTOR_CATEGORIES as readonly string[]).includes(value);
}

function checkIdentity(name: string): { id: string; category: DoctorCategory } {
  switch (name) {
    case 'Node version':
      return { id: 'qaira.doctor.node.version', category: 'system' };
    case '.qaira/ directory':
      return { id: 'qaira.doctor.project.directory', category: 'project' };
    case 'SQLite DB':
      return { id: 'qaira.doctor.storage.database', category: 'storage' };
    case 'Audit chain':
      return { id: 'qaira.doctor.storage.audit_chain', category: 'storage' };
    case 'Database migrations':
      return { id: 'qaira.doctor.storage.migrations', category: 'storage' };
    case 'config.yaml':
      return { id: 'qaira.doctor.config.schema', category: 'config' };
    case 'Evidence signing':
      return { id: 'qaira.doctor.evidence.signing', category: 'security' };
    case 'Test fixtures':
      return { id: 'qaira.doctor.config.fixtures', category: 'config' };
    case 'Test helpers':
      return { id: 'qaira.doctor.config.helpers', category: 'config' };
    case 'Grounding sign-in':
      return { id: 'qaira.doctor.config.ground_storage_state', category: 'config' };
    case 'Playwright':
      return { id: 'qaira.doctor.runner.playwright', category: 'runner' };
    case 'axe-core (a11y)':
      return { id: 'qaira.doctor.runner.axe_core', category: 'runner' };
    case 'MCP servers':
      return { id: 'qaira.doctor.integration.mcp', category: 'integration' };
    case 'Chromium binary':
      return { id: 'qaira.doctor.runner.chromium_binary', category: 'runner' };
    case 'MCP connectivity':
      return { id: 'qaira.doctor.integration.mcp_connectivity', category: 'integration' };
    case 'Workflows':
      return { id: 'qaira.doctor.storage.workflows', category: 'storage' };
    default:
      if (name.endsWith('_API_KEY')) {
        return { id: 'qaira.doctor.provider.api_key', category: 'provider' };
      }
      return { id: 'qaira.doctor.internal.unknown_check', category: 'system' };
  }
}

function defaultRemediation(id: string, name: string): string {
  switch (id) {
    case 'qaira.doctor.node.version':
      return `Install Node ${MIN_NODE_VERSION} or newer, then rerun \`qaira doctor --category system\`.`;
    case 'qaira.doctor.provider.api_key':
      return `Export a non-empty ${name} value in the current shell; never place the key in config.yaml.`;
    case 'qaira.doctor.project.directory':
      return 'Run `qaira init` from the repository root.';
    case 'qaira.doctor.config.fixtures':
      return 'Point `testing.fixtures` at the project-relative .ts module that exports your extended Playwright `test` (e.g. `tests/fixtures.ts`), or unset it.';
    case 'qaira.doctor.config.helpers':
      return 'List only existing project-relative .ts modules in `testing.helpers` (e.g. `tests/pages/login-page.ts`), or remove the missing ones.';
    case 'qaira.doctor.config.ground_storage_state':
      return 'Run your sign-in setup step to write the Playwright storage state (e.g. `playwright/.auth/user.json`), point `testing.groundStorageState` at it, or unset it.';
    case 'qaira.doctor.storage.database':
      return 'Restore `.qaira/workflows.db` from a trusted backup, or move the damaged file aside before reinitializing Qaira.';
    case 'qaira.doctor.storage.audit_chain':
      return 'Restore `.qaira/workflows.db` from a trusted backup; do not edit the append-only audit log.';
    case 'qaira.doctor.storage.migrations':
      return 'Back up `.qaira/workflows.db` before applying pending forward-only migrations; Doctor is read-only and will not modify the database.';
    case 'qaira.doctor.config.schema':
      return 'Correct `.qaira/config.yaml`, then run `qaira doctor --category config`.';
    case 'qaira.doctor.evidence.signing':
      return 'Set the configured Ed25519 key environment variables, then run `qaira doctor --category security`.';
    case 'qaira.doctor.runner.playwright':
      return 'Install `@playwright/test`, run `npx playwright install`, then rerun `qaira doctor --category runner`.';
    case 'qaira.doctor.runner.axe_core':
      return 'Install `@axe-core/playwright` before running `qaira a11y`.';
    case 'qaira.doctor.integration.mcp':
      return 'Run `qaira mcp list`, then remove or re-add each invalid server using a supported stdio command.';
    case 'qaira.doctor.runner.chromium_binary':
      return 'Run `npx playwright install chromium`, then rerun `qaira doctor --category runner`.';
    case 'qaira.doctor.integration.mcp_connectivity':
      return 'Run `qaira mcp test <name>` for the reported server, then correct its command, arguments, or referenced environment variables.';
    default:
      return 'Rerun `qaira doctor --debug` and report the stable check ID with its detail.';
  }
}

function enrichCheck(input: DoctorCheckInput): DoctorCheck {
  const identity =
    input.id !== undefined && input.category !== undefined
      ? { id: input.id, category: input.category }
      : checkIdentity(input.name);
  const severity: DoctorSeverity =
    input.status === 'fail' ? 'error' : input.status === 'warn' ? 'warning' : 'info';
  const check: DoctorCheck = {
    ...identity,
    name: input.name,
    severity,
    status: input.status,
    detail: input.detail,
  };
  if (input.subject !== undefined) check.subject = input.subject;
  const remediation =
    input.remediation ??
    (input.status === 'warn' || input.status === 'fail'
      ? defaultRemediation(identity.id, input.name)
      : undefined);
  if (remediation !== undefined) check.remediation = remediation;
  if (input.fix !== undefined) check.fix = input.fix;
  return check;
}

/** Read-only local diagnostics. Network-backed checks are added only by explicit deep mode. */
/**
 * `qaira doctor --env` short-circuit. Returns the runtime env snapshot
 * (presence + length, never the actual key) so beta users can paste
 * it into bug reports without leaking secrets.
 */
export function runDoctorEnv(): DoctorEnvResult {
  return { exitCode: ExitCode.SUCCESS, envSnapshot: snapshotEnv() };
}

/**
 * Text form of `qaira doctor --env`: both provider keys and every
 * user-facing setting, secrets as presence + length only.
 */
export function formatEnvSnapshot(snap: EnvSnapshot): string {
  const key = (k: { present: boolean; length: number }): string =>
    k.present ? `set (length ${k.length})` : 'not set';
  const lines = [
    `ANTHROPIC_API_KEY: ${key(snap.anthropicApiKey)}`,
    `OPENAI_API_KEY: ${key(snap.openaiApiKey)}`,
  ];
  for (const s of snap.settings) {
    const state = !s.set
      ? 'not set'
      : s.value !== undefined
        ? s.value
        : `set (length ${s.length ?? 0})`;
    lines.push(`${s.name}: ${state}`, `  ${s.description}`);
  }
  return `${lines.join('\n')}\n`;
}

/** Test seam: a fetch for the provider SDK, so the live key check can be mocked. */
export interface DoctorProviderDependencies {
  fetch?: ProviderFetch;
  timeoutMs?: number;
}

const API_KEY_ACCEPTED_ID = 'qaira.doctor.provider.api_key_accepted';
const MODEL_AVAILABLE_ID = 'qaira.doctor.provider.model';

/**
 * Add the live API key check to a doctor result (defect 20): one cheap
 * authenticated call (list models, 5s timeout, no retries) that tells a
 * rejected key from an unreachable network and a provider-side error. A key
 * the provider rejects fails the check and makes doctor exit 4 — the code
 * every command uses for a rejected key. Unreachable and provider errors are
 * warnings: the key could not be checked. Skipped with `offline`, under a
 * category other than `provider`, and when no key is set.
 *
 * @param base The result of `runDoctor` / `runDoctorDeep`.
 * @param opts The doctor options (category, offline, config selection).
 * @param deps Test seam for the provider fetch and timeout.
 */
export async function withProviderKeyCheck(
  base: DoctorResult,
  opts: DoctorOptions = {},
  deps: DoctorProviderDependencies = {},
): Promise<DoctorResult> {
  if (opts.offline === true) return base;
  if (opts.category !== undefined && opts.category !== 'provider') return base;
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const loaded = loadQairaConfig(cwd, opts.configSelection);
  const { provider, apiKeyEnv } = resolveProviderFromConfig(loaded);
  const model = loaded.config?.llm.model ?? defaultModelFor(provider);
  const envVar = apiKeyEnv ?? (provider === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY');
  const key = readProviderApiKey(provider, apiKeyEnv);
  const input: DoctorCheckInput = {
    id: API_KEY_ACCEPTED_ID,
    name: 'API key accepted',
    category: 'provider',
    status: 'skip',
    detail: `skipped (${envVar} is not set)`,
  };
  let lastRequestId: string | undefined;
  if (key !== undefined) {
    const check = await verifyProviderKey({
      provider,
      apiKey: key,
      envVar,
      timeoutMs: deps.timeoutMs ?? 5_000,
      ...(deps.fetch !== undefined ? { fetch: deps.fetch } : {}),
    });
    input.status = check.status === 'ok' ? 'ok' : check.status === 'rejected' ? 'fail' : 'warn';
    input.detail = check.detail;
    lastRequestId = check.requestId;
    if (check.status === 'rejected') {
      input.remediation = `Create a new key and export it as ${envVar}, then rerun \`qaira doctor --category provider\`.`;
    } else if (check.status !== 'ok') {
      input.remediation =
        'Rerun `qaira doctor --category provider` when the provider is reachable; use --offline to skip this check.';
    }
  }
  const liveCheck = enrichCheck(input);
  if (lastRequestId !== undefined) liveCheck.requestId = lastRequestId;
  const checks = [...base.checks, liveCheck];

  // The model Qaira will call must be available to this key; a wrong or
  // retired id otherwise fails only in the middle of a workflow (roadmap
  // 6.2). Checked only once the key is accepted — a network call, like the
  // key check, so --offline skips both.
  const modelInput: DoctorCheckInput = {
    id: MODEL_AVAILABLE_ID,
    name: 'Model available',
    category: 'provider',
    status: 'skip',
    detail: `skipped (${model}; the key was not accepted)`,
  };
  if (key !== undefined && input.status === 'ok') {
    const check = await verifyProviderModel({
      provider,
      apiKey: key,
      model,
      envVar,
      timeoutMs: deps.timeoutMs ?? 5_000,
      ...(deps.fetch !== undefined ? { fetch: deps.fetch } : {}),
    });
    modelInput.status =
      check.status === 'ok' ? 'ok' : check.status === 'unavailable' ? 'fail' : 'warn';
    modelInput.detail = check.detail;
    if (check.status === 'unavailable') {
      modelInput.remediation = `Set a model this key can use: \`qaira config set llm.model <id>\`, or remove llm.model to use the ${provider} default.`;
    } else if (check.status !== 'ok') {
      modelInput.remediation =
        'Rerun `qaira doctor --category provider` when the provider is reachable; use --offline to skip this check.';
    }
  }
  checks.push(enrichCheck(modelInput));
  const rejected = checks.some(
    (c) => (c.id === API_KEY_ACCEPTED_ID || c.id === MODEL_AVAILABLE_ID) && c.status === 'fail',
  );
  const exitCode: ExitCode = rejected
    ? ExitCode.LLM_ERROR
    : checks.some((c) => c.status === 'fail')
      ? ExitCode.TOOL_ERROR
      : ExitCode.SUCCESS;
  return { ...base, exitCode, checks };
}

export function runDoctor(opts: DoctorOptions = {}): DoctorResult {
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const loadedConfig = loadQairaConfig(cwd, opts.configSelection);
  const inputs: DoctorCheckInput[] = [];

  inputs.push(checkNode());

  const apiKeyCheck = checkProviderApiKey(loadedConfig);
  inputs.push(apiKeyCheck);

  const qairaDir = path.join(cwd, '.qaira');
  const qairaExists = existsSync(qairaDir) && safeIsDir(qairaDir);
  inputs.push({
    name: '.qaira/ directory',
    status: qairaExists ? 'ok' : 'fail',
    detail: qairaExists
      ? `present at ${qairaDir}`
      : `missing at ${qairaDir}. Run \`qaira init\` first.`,
  });

  if (qairaExists) {
    const dbPath = path.join(qairaDir, 'workflows.db');
    if (!existsSync(dbPath)) {
      inputs.push({
        name: 'SQLite DB',
        status: 'fail',
        detail: `workflows.db missing at ${dbPath}.`,
      });
      inputs.push({
        name: 'Database migrations',
        status: 'skip',
        detail: 'skipped (workflows.db is missing)',
      });
      inputs.push({
        name: 'Audit chain',
        status: 'skip',
        detail: 'skipped (workflows.db is missing)',
      });
    } else {
      const dbCheck = checkDb(dbPath);
      inputs.push(...dbCheck);
    }
  } else {
    inputs.push({ name: 'SQLite DB', status: 'skip', detail: 'skipped (no .qaira/)' });
    inputs.push({ name: 'Audit chain', status: 'skip', detail: 'skipped (no .qaira/)' });
    inputs.push({
      name: 'Database migrations',
      status: 'skip',
      detail: 'skipped (no .qaira/)',
    });
  }

  const configCheck = checkConfig(loadedConfig, qairaExists);
  const configFix = qairaExists ? inspectConfigMigrationFix(cwd) : undefined;
  if (configFix !== undefined) {
    configCheck.fix = configFix;
    configCheck.remediation =
      'Preview with `qaira config migrate`; apply the allowlisted migration with `qaira doctor --fix --category config`.';
  }
  inputs.push(configCheck);
  inputs.push(checkEvidenceSigning(loadedConfig, qairaExists));
  const fixturesCheck = checkFixturesPath(loadedConfig, cwd);
  if (fixturesCheck !== undefined) inputs.push(fixturesCheck);
  const helpersCheck = checkHelperPaths(loadedConfig, cwd);
  if (helpersCheck !== undefined) inputs.push(helpersCheck);
  const storageStateCheck = checkGroundStorageState(loadedConfig, cwd);
  if (storageStateCheck !== undefined) inputs.push(storageStateCheck);
  const installed = opts.isPackageInstalled ?? isInstalled;
  inputs.push(checkPlaywright(cwd, installed));
  inputs.push(checkChromiumBinary(cwd, installed));
  inputs.push(checkAxeCore(cwd, installed));

  inputs.push(checkMcpServers(qairaDir, qairaExists));
  inputs.push(checkAbandonedWorkflows(qairaDir, qairaExists));
  inputs.push(checkDatabaseNotTracked(cwd, qairaExists, opts.gitLsFiles));

  const allChecks = inputs.map(enrichCheck);
  const checks =
    opts.category === undefined
      ? allChecks
      : allChecks.filter((check) => check.category === opts.category);

  const exitCode: ExitCode = checks.some((c) => c.status === 'fail')
    ? ExitCode.TOOL_ERROR
    : ExitCode.SUCCESS;

  return { exitCode, checks };
}

/**
 * Apply only Doctor fixes on the hardcoded safe-local allowlist, then rerun selected checks.
 * The current allowlist contains repository configuration migration only.
 */
export function runDoctorFix(opts: DoctorOptions = {}): DoctorFixResult {
  const before = runDoctor(opts);
  const descriptor = before.checks.find(
    (check) => check.fix?.id === 'qaira.doctor.fix.config_migration',
  )?.fix;
  if (descriptor === undefined) return { ...before, fixes: [] };

  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const configPath = path.join(cwd, '.qaira', 'config.yaml');
  try {
    const applied = applyConfigMigration(configPath);
    if (!applied.changed) {
      return {
        ...runDoctor(opts),
        fixes: [
          {
            id: descriptor.id,
            checkId: 'qaira.doctor.config.schema',
            status: 'not-needed',
            detail: 'Configuration became current before the fix was applied; no file was changed.',
            operations: [],
          },
        ],
      };
    }
    const action: DoctorFixAction = {
      id: descriptor.id,
      checkId: 'qaira.doctor.config.schema',
      status: 'applied',
      detail: `Applied ${applied.operations.length} configuration migration operation${applied.operations.length === 1 ? '' : 's'}; original preserved in ${applied.backupPath}.`,
      operations: applied.operations,
      ...(applied.backupPath === undefined ? {} : { backupPath: applied.backupPath }),
    };
    return { ...runDoctor(opts), fixes: [action] };
  } catch {
    return {
      ...before,
      exitCode: ExitCode.TOOL_ERROR,
      fixes: [
        {
          id: descriptor.id,
          checkId: 'qaira.doctor.config.schema',
          status: 'failed',
          detail:
            'The allowlisted configuration migration failed; the original config remains available.',
          operations: [],
        },
      ],
    };
  }
}

/**
 * Explicit deep diagnostics. Normal Doctor remains offline and synchronous; this path may
 * initialize configured local stdio integrations but never calls tools or performs writes.
 */
export async function runDoctorDeep(
  opts: DoctorDeepOptions = {},
  deps: DoctorDeepDependencies = {},
): Promise<DoctorResult> {
  const base = runDoctor(opts);
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const inputs: DoctorCheckInput[] = [];

  // The Chromium executable check is part of every run (runDoctor) since defect 9d.

  // Read the configured fixtures module with the compiler (types only).
  let checksBase = base.checks;
  const fixtures =
    opts.category === undefined || opts.category === 'config'
      ? loadQairaConfig(cwd, opts.configSelection).config?.testing.fixtures
      : undefined;
  if (fixtures !== undefined) {
    const inspected = await inspectProjectFixtures({ cwd, fixtures });
    checksBase = checksBase.filter((check) => check.id !== 'qaira.doctor.config.fixtures');
    inputs.push(
      inspected.ok
        ? {
            name: 'Test fixtures',
            status: 'ok',
            detail:
              inspected.fixtures.fixtures.length === 0
                ? `${fixtures} exports test, with no fixtures beyond Playwright's`
                : `${fixtures} provides ${inspected.fixtures.fixtures.map((f) => f.name).join(', ')}`,
          }
        : {
            name: 'Test fixtures',
            status: 'fail',
            detail: `${inspected.code}: ${inspected.message}`,
          },
    );
  }

  if (opts.category === undefined || opts.category === 'integration') {
    const inventory = readDeepMcpInventory(cwd);
    if (!inventory.available) {
      inputs.push({
        id: 'qaira.doctor.integration.mcp_connectivity',
        name: 'MCP connectivity',
        category: 'integration',
        status: 'skip',
        detail: inventory.detail,
      });
    } else if (inventory.servers.length === 0) {
      inputs.push({
        id: 'qaira.doctor.integration.mcp_connectivity',
        name: 'MCP connectivity',
        category: 'integration',
        status: 'ok',
        detail: 'no enabled valid stdio servers configured',
      });
    } else {
      const timeoutMs = normalizeDeepTimeout(opts.timeoutMs);
      const probe = deps.probeMcpServer ?? probeMcpServerTools;
      for (const server of inventory.servers) {
        const { missing } = resolveEnvReferences(server.env);
        if (missing.length > 0) {
          inputs.push({
            id: 'qaira.doctor.integration.mcp_connectivity',
            name: 'MCP connectivity',
            subject: server.name,
            category: 'integration',
            status: 'fail',
            detail: `qaira.doctor.mcp_env_missing: unresolved environment references (${missing.join(', ')})`,
            remediation:
              'Export the referenced environment variables, then run `qaira mcp test ' +
              JSON.stringify(server.name) +
              '`.',
          });
          continue;
        }
        try {
          const toolCount = await withDoctorTimeout(probe(server, timeoutMs), timeoutMs);
          inputs.push({
            id: 'qaira.doctor.integration.mcp_connectivity',
            name: 'MCP connectivity',
            subject: server.name,
            category: 'integration',
            status: 'ok',
            detail: `initialized successfully; ${toolCount} ${toolCount === 1 ? 'tool' : 'tools'} discovered`,
          });
        } catch (error) {
          const code =
            error instanceof DoctorProbeTimeoutError
              ? 'qaira.doctor.mcp_timeout'
              : error instanceof McpError
                ? error.code
                : 'qaira.doctor.mcp_probe_failed';
          inputs.push({
            id: 'qaira.doctor.integration.mcp_connectivity',
            name: 'MCP connectivity',
            subject: server.name,
            category: 'integration',
            status: 'fail',
            detail: `${code}: initialization or tool discovery failed`,
            remediation:
              'Run `qaira mcp test ' +
              JSON.stringify(server.name) +
              '`, then correct the server command, arguments, or referenced environment variables.',
          });
        }
      }
    }
  }

  const checks = [...checksBase, ...inputs.map(enrichCheck)];
  const exitCode = checks.some((check) => check.status === 'fail')
    ? ExitCode.TOOL_ERROR
    : ExitCode.SUCCESS;
  return { exitCode, checks };
}

/**
 * Workflows no process is running any more (a crash or a killed terminal
 * left them "running"), with the command that lists them and how to resume
 * or close each (v0.6 recovery guidance). Read-only.
 */
function checkAbandonedWorkflows(qairaDir: string, qairaExists: boolean): DoctorCheckInput {
  const name = 'Workflows';
  if (!qairaExists) return { name, status: 'skip', detail: 'skipped (no .qaira/)' };
  const dbPath = path.join(qairaDir, 'workflows.db');
  if (!existsSync(dbPath)) return { name, status: 'skip', detail: 'skipped (no workflows.db)' };
  let storage: Storage | undefined;
  try {
    storage = Storage.open(dbPath, { skipMigrations: true });
    const workflows = new WorkflowsRepository(storage.db);
    const now = new Date();
    const abandoned = workflows
      .list({ status: 'running', limit: 1000 })
      .filter((w) => isAbandoned(w, workflows.leaseExpiresAt(w.id), now));
    if (abandoned.length === 0) {
      return { name, status: 'ok', detail: 'no abandoned workflows' };
    }
    return {
      name,
      status: 'warn',
      detail: `${abandoned.length} abandoned workflow(s): no progress for ${ABANDONED_AFTER_MS / 60_000} min and no process holds them`,
      remediation:
        'Run `qaira history --status abandoned` to list them; each line shows how to resume it ' +
        'or close it with `qaira history --abandon <id>`.',
    };
  } catch (err) {
    return {
      name,
      status: 'warn',
      detail: `could not inspect workflows: ${(err as Error).message}`,
    };
  } finally {
    storage?.close();
  }
}

/**
 * `.qaira/workflows.db` holds this machine's audit history and its MCP server commands. When it
 * is committed, a cloned repository can supply a server command Qaira would launch, and every
 * developer's history collides in git. New projects gitignore it; this flags older ones.
 * Read-only: it never untracks the file itself.
 */
function checkDatabaseNotTracked(
  cwd: string,
  qairaExists: boolean,
  lsFiles: (cwd: string, file: string) => string | null = gitLsFiles,
): DoctorCheckInput {
  const name = 'Database in git';
  const identity = { id: 'qaira.doctor.storage.database_tracked', category: 'storage' } as const;
  if (!qairaExists) return { ...identity, name, status: 'skip', detail: 'skipped (no .qaira/)' };
  const tracked = lsFiles(cwd, '.qaira/workflows.db');
  if (tracked === null) {
    return { ...identity, name, status: 'skip', detail: 'skipped (not a git repository)' };
  }
  if (tracked.trim().length === 0) {
    return { ...identity, name, status: 'ok', detail: '.qaira/workflows.db is not tracked' };
  }
  return {
    ...identity,
    name,
    status: 'warn',
    detail:
      '.qaira/workflows.db is tracked by git: a clone could supply MCP server commands, and ' +
      'audit history from different machines collides',
    remediation:
      'Run `git rm --cached .qaira/workflows.db`, add `workflows.db` to `.qaira/.gitignore`, and ' +
      'commit. Visual baselines stay shared through `.qaira/baselines/manifest.json`.',
  };
}

/** `git ls-files -- <file>` output, or null when git is missing or `cwd` is not a repository. */
function gitLsFiles(cwd: string, file: string): string | null {
  const result = spawnSync('git', ['ls-files', '--', file], {
    cwd,
    encoding: 'utf8',
    shell: false,
    timeout: 10_000,
  });
  return result.status === 0 ? result.stdout : null;
}

function checkMcpServers(qairaDir: string, qairaExists: boolean): DoctorCheckInput {
  const name = 'MCP servers';
  if (!qairaExists) return { name, status: 'skip', detail: 'skipped (no .qaira/)' };
  const dbPath = path.join(qairaDir, 'workflows.db');
  if (!existsSync(dbPath)) return { name, status: 'skip', detail: 'skipped (no workflows.db)' };

  let storage: Storage | undefined;
  try {
    storage = Storage.open(dbPath, { skipMigrations: true });
    const servers = new McpServersRepository(storage.db).list();
    if (servers.length === 0) {
      return { name, status: 'ok', detail: 'no servers configured' };
    }
    const unsupported = servers.filter((server) => server.type !== 'stdio');
    const invalidStdio = servers.filter(
      (server) => server.type === 'stdio' && !server.command?.trim(),
    );
    if (unsupported.length > 0 || invalidStdio.length > 0) {
      const details: string[] = [];
      if (unsupported.length > 0) {
        details.push(
          `unsupported transport on ${unsupported.map((server) => server.name).join(', ')} (only stdio is available)`,
        );
      }
      if (invalidStdio.length > 0) {
        details.push(`missing command on ${invalidStdio.map((server) => server.name).join(', ')}`);
      }
      return { name, status: 'warn', detail: details.join('; ') };
    }
    const enabled = servers.filter((server) => server.enabled).length;
    return {
      name,
      status: 'ok',
      detail: `${servers.length} configured (${enabled} enabled); local configuration valid`,
    };
  } catch (err) {
    return {
      name,
      status: 'fail',
      detail: `could not inspect MCP configuration: ${(err as Error).message}`,
    };
  } finally {
    storage?.close();
  }
}

function checkConfig(loaded: LoadedConfig, qairaExists: boolean): DoctorCheckInput {
  const name = 'config.yaml';
  if (!qairaExists) return { name, status: 'skip', detail: 'skipped (no .qaira/)' };
  if (!loaded.valid) {
    const first = loaded.diagnostics.find((diagnostic) => diagnostic.severity === 'error');
    return {
      name,
      status: 'fail',
      detail: `invalid layered config — ${first?.message ?? 'schema validation failed'}`,
    };
  }
  if (loaded.layers.length === 0) {
    return { name, status: 'skip', detail: 'not present (defaults will be used)' };
  }
  if (loaded.diagnostics.length > 0) {
    const paths = loaded.diagnostics.map((diagnostic) => diagnostic.path).join(', ');
    return {
      name,
      status: 'warn',
      detail: `layered schema valid with ${loaded.diagnostics.length} warning${loaded.diagnostics.length === 1 ? '' : 's'}: ${paths}`,
      remediation: 'Run `qaira config validate` for actionable configuration diagnostics.',
    };
  }
  return { name, status: 'ok', detail: 'valid' };
}

function inspectConfigMigrationFix(cwd: string): DoctorFixDescriptor | undefined {
  const configPath = path.join(cwd, '.qaira', 'config.yaml');
  if (!existsSync(configPath)) return undefined;
  try {
    const plan = planConfigMigration(readFileSync(configPath, 'utf-8'));
    if (!plan.changed) return undefined;
    return {
      id: 'qaira.doctor.fix.config_migration',
      safety: 'safe-local',
      description: `Apply ${plan.operations.length} versioned configuration migration operation${plan.operations.length === 1 ? '' : 's'} with a side-by-side backup.`,
      previewCommand: 'qaira config migrate',
      operationCount: plan.operations.length,
    };
  } catch {
    return undefined;
  }
}

/**
 * The project's fixtures module (`testing.fixtures`), reported only when set.
 * Cheap path check here; `--deep` reads its fixtures with the compiler.
 */
function checkFixturesPath(loaded: LoadedConfig, cwd: string): DoctorCheckInput | undefined {
  const fixtures = loaded.config?.testing.fixtures;
  if (fixtures === undefined) return undefined;
  const name = 'Test fixtures';
  const file = path.resolve(cwd, fixtures);
  const inside = !path.relative(cwd, file).startsWith('..') && !path.isAbsolute(fixtures);
  if (!inside || !fixtures.endsWith('.ts') || !existsSync(file)) {
    return {
      name,
      status: 'fail',
      detail: `testing.fixtures (${fixtures}) is not an existing .ts module inside the project`,
    };
  }
  return {
    name,
    status: 'ok',
    detail: `${fixtures} (run \`qaira doctor --deep\` to read its fixtures)`,
  };
}

function checkHelperPaths(loaded: LoadedConfig, cwd: string): DoctorCheckInput | undefined {
  const helpers = loaded.config?.testing.helpers;
  if (helpers === undefined || helpers.length === 0) return undefined;
  const name = 'Test helpers';
  const unusable = helpers.filter((helper) => {
    const file = path.resolve(cwd, helper);
    const inside = !path.relative(cwd, file).startsWith('..') && !path.isAbsolute(helper);
    return !inside || !helper.endsWith('.ts') || !existsSync(file);
  });
  if (unusable.length > 0) {
    return {
      name,
      status: 'fail',
      detail: `testing.helpers lists modules that are not existing .ts files inside the project: ${unusable.join(', ')}`,
    };
  }
  return { name, status: 'ok', detail: `${helpers.length} module(s): ${helpers.join(', ')}` };
}

function checkGroundStorageState(loaded: LoadedConfig, cwd: string): DoctorCheckInput | undefined {
  const storageState = loaded.config?.testing.groundStorageState;
  if (storageState === undefined) return undefined;
  const name = 'Grounding sign-in';
  const checked = checkStorageState({ cwd, storageState });
  if (!checked.ok) return { name, status: 'fail', detail: checked.message };
  return { name, status: 'ok', detail: `${storageState} (Playwright storage state)` };
}

function checkEvidenceSigning(loaded: LoadedConfig, qairaExists: boolean): DoctorCheckInput {
  const name = 'Evidence signing';
  if (!qairaExists) return { name, status: 'skip', detail: 'skipped (no .qaira/)' };
  if (!loaded.valid || loaded.config === undefined) {
    return { name, status: 'skip', detail: 'skipped (layered configuration is invalid)' };
  }

  const signing = loaded.config.evidence.signing;
  if (!signing.enabled) {
    return { name, status: 'ok', detail: 'disabled; evidence bundles are unsigned' };
  }
  const privateKey = process.env[signing.privateKeyEnv];
  const publicKey = process.env[signing.publicKeyEnv];
  const missing = [
    ...(privateKey === undefined || privateKey.trim().length === 0 ? [signing.privateKeyEnv] : []),
    ...(publicKey === undefined || publicKey.trim().length === 0 ? [signing.publicKeyEnv] : []),
  ];
  if (missing.length > 0) {
    return {
      name,
      status: 'fail',
      detail: `enabled but missing ${missing.join(' and ')}; set Ed25519 PEM keys in the environment`,
    };
  }
  try {
    const keyInfo = inspectEvidenceSigningKeyPair(privateKey!, publicKey!, signing.keyId);
    return {
      name,
      status: 'ok',
      detail: `${keyInfo.keyId}; Ed25519 key pair valid (public fingerprint ${keyInfo.publicKeySha256.slice(0, 16)}…)`,
    };
  } catch (error) {
    return {
      name,
      status: 'fail',
      detail: `invalid signing keys: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function checkNode(): DoctorCheckInput {
  const version = process.versions.node;
  if (meetsMinimumNode(version)) {
    return { name: 'Node version', status: 'ok', detail: `Node ${version}` };
  }
  return {
    name: 'Node version',
    status: 'fail',
    detail: `Node ${version} is below the required v${MIN_NODE_VERSION} (the first release with node:sqlite unflagged).`,
  };
}

/**
 * Resolve the configured LLM provider (+ optional apiKeyEnv override) from
 * the layered config. Defaults to anthropic when resolution fails.
 */
function resolveProviderFromConfig(loaded: LoadedConfig): {
  provider: 'anthropic' | 'openai';
  apiKeyEnv?: string;
} {
  if (loaded.config === undefined) return { provider: 'anthropic' };
  const out: { provider: 'anthropic' | 'openai'; apiKeyEnv?: string } = {
    provider: loaded.config.llm.provider,
  };
  if (loaded.config.llm.apiKeyEnv !== undefined) out.apiKeyEnv = loaded.config.llm.apiKeyEnv;
  return out;
}

function checkProviderApiKey(loaded: LoadedConfig): DoctorCheckInput {
  const { provider, apiKeyEnv } = resolveProviderFromConfig(loaded);
  const envVar = apiKeyEnv ?? (provider === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY');

  // Use the SAME reader the LLM client uses (trims, treats whitespace-only as
  // unset) so doctor can't give a false green where the client would reject.
  const key = readProviderApiKey(provider, apiKeyEnv);
  if (key !== undefined) {
    return { name: envVar, status: 'ok', detail: `set in environment (provider: ${provider})` };
  }
  const raw = process.env[envVar];
  if (typeof raw === 'string' && raw.length > 0) {
    return {
      name: envVar,
      status: 'warn',
      detail: 'set but blank/whitespace-only — LLM commands will fail; export a real key',
    };
  }
  return {
    name: envVar,
    status: 'warn',
    detail: `not set; export it before running LLM-backed commands (provider: ${provider})`,
  };
}

function checkDb(dbPath: string): DoctorCheckInput[] {
  const out: DoctorCheckInput[] = [];
  let storage: Storage | null = null;
  try {
    // doctor is a READ-ONLY health check — open with skipMigrations so it
    // never silently mutates the user's DB (running pending migrations).
    storage = Storage.open(dbPath, { skipMigrations: true });
    const auditCount = (
      storage.db.prepare('SELECT COUNT(*) as count FROM audit_log').get() as { count: number }
    ).count;
    out.push({
      name: 'SQLite DB',
      status: 'ok',
      detail: `readable, ${auditCount} audit ${auditCount === 1 ? 'entry' : 'entries'}`,
    });

    out.push(checkMigrationState(storage));

    try {
      const logger = new AuditLogger(storage.db);
      const verified = logger.verifyChain();
      if (verified.valid) {
        out.push({
          name: 'Audit chain',
          status: 'ok',
          detail: `chain valid (${verified.totalChecked} ${verified.totalChecked === 1 ? 'entry' : 'entries'})`,
        });
      } else {
        out.push({
          name: 'Audit chain',
          status: 'fail',
          detail: `chain BROKEN at ${verified.brokenAt}: ${verified.reason}`,
        });
      }
    } catch (err) {
      out.push({
        name: 'Audit chain',
        status: 'fail',
        detail: `qaira.doctor.audit_failed: ${(err as Error).message}`,
      });
    }
  } catch (err) {
    const code = err instanceof StorageError ? err.code : 'qaira.doctor.db_failed';
    out.push({
      name: 'SQLite DB',
      status: 'fail',
      detail: `${code}: ${(err as Error).message}`,
    });
    out.push({
      name: 'Database migrations',
      status: 'skip',
      detail: 'skipped (database could not be read)',
    });
    out.push({
      name: 'Audit chain',
      status: 'skip',
      detail: 'skipped (database could not be read)',
    });
  } finally {
    if (storage) storage.close();
  }
  return out;
}

function checkMigrationState(storage: Storage): DoctorCheckInput {
  try {
    const migrations = inspectMigrations(storage.db, DEFAULT_MIGRATIONS_DIR);
    if (migrations.drifted.length > 0) {
      return {
        name: 'Database migrations',
        status: 'fail',
        detail: `checksum drift: ${migrations.drifted.map((entry) => entry.filename).join(', ')}`,
        remediation:
          'Restore the matching migration files or database from a trusted backup; never rewrite an applied forward-only migration.',
      };
    }
    if (migrations.pending.length > 0 || migrations.orphaned.length > 0) {
      const details = [
        ...(migrations.pending.length > 0 ? [`pending: ${migrations.pending.join(', ')}`] : []),
        ...(migrations.orphaned.length > 0
          ? [`recorded but unavailable: ${migrations.orphaned.join(', ')}`]
          : []),
      ];
      return {
        name: 'Database migrations',
        status: 'warn',
        detail: details.join('; '),
      };
    }
    return {
      name: 'Database migrations',
      status: 'ok',
      detail: `current; ${migrations.applied.length} migration${migrations.applied.length === 1 ? '' : 's'} verified by checksum`,
    };
  } catch (err) {
    return {
      name: 'Database migrations',
      status: 'fail',
      detail: `migration metadata unreadable: ${(err as Error).message}`,
      remediation:
        'Restore `.qaira/workflows.db` from a trusted backup; do not rewrite forward-only migration metadata.',
    };
  }
}

/**
 * True when `pkg` resolves from the project, i.e. it is installed, not just
 * declared (defect 9d). A package whose `exports` has no CommonJS entry still
 * counts: it was found.
 */
function isInstalled(cwd: string, pkg: string): boolean {
  try {
    createRequire(path.join(cwd, 'package.json')).resolve(pkg);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === 'ERR_PACKAGE_PATH_NOT_EXPORTED';
  }
}

/** The installed version of `pkg` as the project resolves it, or null. */
function installedVersion(cwd: string, pkg: string): string | null {
  try {
    const manifest = createRequire(path.join(cwd, 'package.json')).resolve(`${pkg}/package.json`);
    const version = (JSON.parse(readFileSync(manifest, 'utf-8')) as { version?: unknown }).version;
    return typeof version === 'string' ? version : null;
  } catch {
    return null;
  }
}

/**
 * A package the project does not declare but that still resolves (from a
 * parent or global node_modules) works, so it is not "not detected" (OpenAI
 * live run). CI installs only what package.json declares, hence the note.
 */
function undeclaredButInstalled(name: string, pkg: string, cwd: string): DoctorCheckInput {
  const version = installedVersion(cwd, pkg);
  return {
    name,
    status: 'ok',
    detail:
      `${pkg}${version !== null ? ` ${version}` : ''} installed, but not declared in package.json ` +
      '(add it to devDependencies so CI installs it)',
  };
}

function checkPlaywright(cwd: string, installed = isInstalled): DoctorCheckInput {
  // Declared (the signal `qaira init` uses) and installed: a package.json entry
  // without `npm install` is the most common first-run failure (defect 9d).
  try {
    const detection = detectProject(cwd);
    if (!detection.hasPlaywright && installed(cwd, '@playwright/test')) {
      return undeclaredButInstalled('Playwright', '@playwright/test', cwd);
    }
    if (!detection.hasPlaywright) {
      return {
        name: 'Playwright',
        status: 'warn',
        detail:
          'not detected — install with `pnpm add -D @playwright/test && npx playwright install` before running `qaira run` or `qaira snapshot`',
      };
    }
    const v = detection.playwrightVersion ?? '(version unknown)';
    if (!installed(cwd, '@playwright/test')) {
      return {
        name: 'Playwright',
        status: 'fail',
        detail: `@playwright/test ${v} is declared in package.json but not installed`,
        remediation:
          'Run `npm install` (or your package manager’s install), then rerun `qaira doctor --category runner`.',
      };
    }
    // The version that actually resolves can differ from the declared range
    // (an ancestor node_modules, a stale lockfile); report the one in use
    // (it showed the declared 1.56.0 while 1.60.0 ran, live test).
    const resolved = installedVersion(cwd, '@playwright/test');
    return {
      name: 'Playwright',
      status: 'ok',
      detail:
        resolved !== null && resolved !== v
          ? `@playwright/test ${resolved} installed (package.json declares ${v})`
          : `@playwright/test ${resolved ?? v} installed`,
    };
  } catch (err) {
    return {
      name: 'Playwright',
      status: 'warn',
      detail: `detection failed: ${(err as Error).message}`,
    };
  }
}

function checkAxeCore(cwd: string, installed = isInstalled): DoctorCheckInput {
  // @axe-core/playwright is an optional peer (like Playwright) — only
  // needed for `qaira a11y`. Warn-only when absent; never an error.
  try {
    const pkgPath = path.join(cwd, 'package.json');
    if (!existsSync(pkgPath)) {
      return { name: 'axe-core (a11y)', status: 'skip', detail: 'no package.json' };
    }
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf-8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const v =
      pkg.dependencies?.['@axe-core/playwright'] ?? pkg.devDependencies?.['@axe-core/playwright'];
    if (v === undefined && installed(cwd, '@axe-core/playwright')) {
      return undeclaredButInstalled('axe-core (a11y)', '@axe-core/playwright', cwd);
    }
    if (v === undefined) {
      return {
        name: 'axe-core (a11y)',
        status: 'warn',
        detail:
          'not detected — install with `npm i -D @axe-core/playwright` before running `qaira a11y`',
      };
    }
    if (!installed(cwd, '@axe-core/playwright')) {
      return {
        name: 'axe-core (a11y)',
        status: 'warn',
        detail: `@axe-core/playwright ${v} is declared in package.json but not installed`,
        remediation: 'Run `npm install` (or your package manager’s install) before `qaira a11y`.',
      };
    }
    return { name: 'axe-core (a11y)', status: 'ok', detail: `@axe-core/playwright ${v} installed` };
  } catch (err) {
    return {
      name: 'axe-core (a11y)',
      status: 'warn',
      detail: `detection failed: ${(err as Error).message}`,
    };
  }
}

/**
 * The Chromium executable the project's Playwright reports, and whether it
 * exists. Part of every doctor run since defect 9d (it used to need --deep):
 * a missing browser is the most common first-run failure.
 */
function checkChromiumBinary(cwd: string, installed = isInstalled): DoctorCheckInput {
  const name = 'Chromium binary';
  if (!detectProject(cwd).hasPlaywright) {
    return { name, status: 'skip', detail: 'skipped (@playwright/test is not declared)' };
  }
  if (!installed(cwd, '@playwright/test')) {
    return { name, status: 'skip', detail: 'skipped (@playwright/test is not installed)' };
  }
  try {
    const requireFromProject = createRequire(path.join(cwd, 'package.json'));
    const playwright = requireFromProject('@playwright/test') as {
      chromium?: { executablePath?: () => string };
    };
    const executablePath = playwright.chromium?.executablePath?.();
    if (typeof executablePath !== 'string' || executablePath.length === 0) {
      return {
        name,
        status: 'fail',
        detail: '@playwright/test did not expose a Chromium executable path',
      };
    }
    if (!existsSync(executablePath)) {
      return {
        name,
        status: 'fail',
        detail: `required Chromium executable is missing at ${executablePath}`,
      };
    }
    return {
      name,
      status: 'ok',
      detail: `required Chromium executable present at ${executablePath}`,
    };
  } catch {
    return {
      name,
      status: 'fail',
      detail: '@playwright/test is installed but cannot be loaded from this project',
    };
  }
}

interface DeepMcpInventory {
  available: boolean;
  detail: string;
  servers: McpServerConfig[];
}

function readDeepMcpInventory(cwd: string): DeepMcpInventory {
  const dbPath = path.join(cwd, '.qaira', 'workflows.db');
  if (!existsSync(dbPath)) {
    return { available: false, detail: 'skipped (no workflows.db)', servers: [] };
  }

  let storage: Storage | undefined;
  try {
    storage = Storage.open(dbPath, { skipMigrations: true });
    const servers = new McpServersRepository(storage.db)
      .list()
      .filter(
        (server) => server.enabled && server.type === 'stdio' && Boolean(server.command?.trim()),
      );
    return { available: true, detail: 'configuration available', servers };
  } catch {
    return {
      available: false,
      detail: 'skipped because local MCP configuration could not be read',
      servers: [],
    };
  } finally {
    storage?.close();
  }
}

async function probeMcpServerTools(server: McpServerConfig, timeoutMs: number): Promise<number> {
  const client = new McpClient({
    servers: [server],
    clientVersion: getQairaVersion(),
    serverStderr: 'ignore',
  });
  try {
    const tools = await withDoctorTimeout(client.listTools(server.name), timeoutMs);
    return tools.length;
  } finally {
    await withDoctorTimeout(client.close(), Math.min(timeoutMs, 1_000)).catch(() => undefined);
  }
}

class DoctorProbeTimeoutError extends Error {
  constructor(timeoutMs: number) {
    super(`Doctor deep probe exceeded ${timeoutMs}ms`);
    this.name = 'DoctorProbeTimeoutError';
  }
}

function withDoctorTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new DoctorProbeTimeoutError(timeoutMs)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

function normalizeDeepTimeout(timeoutMs: number | undefined): number {
  return timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs >= 1
    ? Math.floor(timeoutMs)
    : DEFAULT_DEEP_TIMEOUT_MS;
}

function safeIsDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}
