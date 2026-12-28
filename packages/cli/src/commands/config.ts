import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { parse as yamlParse, stringify as yamlStringify } from 'yaml';
import type { z } from 'zod';
import {
  defaultModelFor,
  type ConfigDiagnostic,
  type ConfigExplanation,
  type ConfigResolution,
} from '@qaira/runtime';
import { QairaConfig } from '@qaira/shared';
import { loadQairaConfig, type ConfigSelection } from '../config-loader.js';
import { runConfigDiff } from '../config-diff.js';
import {
  applyConfigMigration,
  ConfigMigrationError,
  planConfigMigration,
  type AppliedConfigMigration,
  type ConfigMigrationPlan,
} from '../config-migrations.js';
import { ExitCode } from '../exit-codes.js';

export type ConfigVerb =
  | 'get'
  | 'set'
  | 'edit'
  | 'show'
  | 'validate'
  | 'explain'
  | 'migrate'
  | 'diff';

export interface ConfigCommandOptions {
  cwd?: string;
  verb: ConfigVerb;
  /** Dot-separated key for get/set (e.g. "mode", "llm.maxLlmCallsPerWorkflow"). */
  key?: string;
  /** New value for set. Parsed as JSON if it looks like JSON; otherwise treated as string. */
  value?: string;
  /**
   * Override the editor command for `qaira config edit`. Defaults to
   * $EDITOR / $VISUAL / `notepad` on Windows / `vi` elsewhere.
   */
  editor?: string;
  /**
   * Test injection: when set, edit() invokes this instead of spawning
   * a real editor. The callback receives the on-disk config text and
   * returns the rewritten text.
   */
  editForTests?: (currentText: string) => string;
  /** `--non-interactive`: `edit` refuses instead of opening an editor. */
  nonInteractive?: boolean;
  json?: boolean;
  quiet?: boolean;
  /** Apply a migration after previewing it. Migrate is read-only by default. */
  write?: boolean;
  /** Compare against this named profile instead of Qaira defaults. */
  againstProfile?: string;
  /** Shared organization/repository/profile/environment/CLI discovery inputs. */
  configSelection?: ConfigSelection;
}

export interface ConfigCommandResult {
  exitCode: ExitCode;
  /** For `get` / `show`: the resolved value. */
  value?: unknown;
  diagnostics?: ConfigDiagnostic[];
  explanations?: ConfigExplanation[];
  /** For `show`: the model the configured provider actually calls. */
  effectiveModel?: string;
  error?: { code: string; message: string };
}

/**
 * Implementation of `qaira config <verb>`. Per CLI Commands §11.
 *
 *   get [key]    Print value (or full config if no key).
 *   set <k> <v>  Set a value; validates against QairaConfig before writing.
 *   edit         Open .qaira/config.yaml in $EDITOR.
 *   show         Print resolved config (after defaults applied).
 *   validate     Report invalid, unknown, ignored, and conflicting fields.
 *   explain      Show the winning source for each resolved value.
 *   diff         Compare resolved values; report only changed paths and origins.
 *
 * `get` returns the raw on-disk value (no defaults applied).
 * `show` returns the parsed-and-defaulted config — useful for
 * "what's actually being used" debugging.
 */
export async function runConfig(opts: ConfigCommandOptions): Promise<ConfigCommandResult> {
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const qairaDir = path.join(cwd, '.qaira');
  const configPath = path.join(qairaDir, 'config.yaml');

  if (!existsSync(qairaDir)) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.config.not_initialized',
        message: `${cwd} is not a Qaira project — run \`qaira init\` first.`,
      },
    };
  }
  if (!existsSync(configPath)) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.config.missing',
        message: `${configPath} does not exist — was the project init'd correctly?`,
      },
    };
  }

  const writeOut = (line: string): void => {
    if (opts.quiet === true) return;
    if (opts.json !== true) process.stdout.write(line + '\n');
  };

  const resolution = loadQairaConfig(cwd, opts.configSelection);
  switch (opts.verb) {
    case 'get':
      return getValue(configPath, opts, writeOut);
    case 'show':
      return showResolved(resolution, opts, writeOut);
    case 'set':
      return setValue(configPath, opts, writeOut);
    case 'edit':
      return await editConfig(configPath, opts, writeOut);
    case 'validate':
      return validateConfig(resolution, opts, writeOut);
    case 'explain':
      return explainConfig(resolution, opts, writeOut);
    case 'migrate':
      return migrateConfig(configPath, opts, writeOut);
    case 'diff':
      return runConfigDiff(cwd, resolution, opts, writeOut);
    default:
      return {
        exitCode: ExitCode.USER_ERROR,
        error: {
          code: 'qaira.config.unknown_verb',
          message: `unknown subcommand "${String(opts.verb)}" — expected get | set | edit | show | validate | explain | migrate | diff.`,
        },
      };
  }
}

// ── verb: migrate ────────────────────────────────────────────────

interface PublicMigrationReport {
  sourceVersion: number;
  targetVersion: number;
  changed: boolean;
  applied: boolean;
  operations: ConfigMigrationPlan['operations'];
  configPath: string;
  backupPath?: string;
}

function migrateConfig(
  configPath: string,
  opts: ConfigCommandOptions,
  writeOut: (s: string) => void,
): ConfigCommandResult {
  try {
    const result =
      opts.write === true
        ? applyConfigMigration(configPath)
        : planConfigMigration(readFileSync(configPath, 'utf-8'));
    const report = publicMigrationReport(configPath, result, opts.write === true);

    if (!report.changed) {
      writeOut(
        `✓ config is current at schema version ${report.targetVersion}; no migration needed.`,
      );
    } else if (report.applied) {
      writeOut(
        `✓ applied ${report.operations.length} configuration migration operation${report.operations.length === 1 ? '' : 's'}.`,
      );
      writeOut(`Backup: ${report.backupPath}`);
    } else {
      writeOut('Configuration migration preview (no files changed):');
      for (const operation of report.operations) writeOut(`  • ${operation.detail}`);
      writeOut('Run `qaira config migrate --write` to apply this plan with a backup.');
    }
    return { exitCode: ExitCode.SUCCESS, value: report };
  } catch (error) {
    const migrationError = error instanceof ConfigMigrationError ? error : undefined;
    return {
      exitCode: migrationError === undefined ? ExitCode.INTERNAL : ExitCode.USER_ERROR,
      error: {
        code: migrationError?.code ?? 'qaira.config.migration_failed',
        message:
          migrationError?.message ?? `configuration migration failed: ${(error as Error).message}`,
      },
    };
  }
}

function publicMigrationReport(
  configPath: string,
  plan: ConfigMigrationPlan | AppliedConfigMigration,
  applied: boolean,
): PublicMigrationReport {
  const backupPath = 'backupPath' in plan ? plan.backupPath : undefined;
  return {
    sourceVersion: plan.sourceVersion,
    targetVersion: plan.targetVersion,
    changed: plan.changed,
    applied: applied && plan.changed,
    operations: plan.operations,
    configPath,
    ...(backupPath === undefined ? {} : { backupPath }),
  };
}

// ── helpers ──────────────────────────────────────────────────────

function readRawConfig(configPath: string): Record<string, unknown> {
  const raw = readFileSync(configPath, 'utf-8');
  const parsed = yamlParse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`config.yaml at ${configPath} is not a YAML object.`);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Walk a dot-separated key into a nested object. Returns undefined
 * for missing paths (NOT throwing) so `get foo.bar.baz` on a missing
 * key prints empty rather than a stack trace.
 */
function readKey(obj: Record<string, unknown>, key: string): unknown {
  const segments = key.split('.');
  let cursor: unknown = obj;
  for (const seg of segments) {
    if (typeof cursor !== 'object' || cursor === null || Array.isArray(cursor)) return undefined;
    cursor = (cursor as Record<string, unknown>)[seg];
    if (cursor === undefined) return undefined;
  }
  return cursor;
}

/**
 * Set a dot-separated key in a nested object, mutating in place.
 * Creates intermediate objects as needed. Throws if a non-leaf
 * segment is currently a non-object (would silently overwrite).
 */
/**
 * Walk QairaConfig's Zod shape to confirm a dotted key path (e.g.
 * "llm.maxLlmCallsPerWorkflow") is a KNOWN config field. Returns null if
 * valid, or the first unknown segment's full path if not.
 *
 * Why this exists: `QairaConfig.parse()` strips unknown keys silently
 * (Zod's default), so a typo'd key like `mdoe` would pass validation but
 * never take effect — a silent failure (hard rule #9). We reject the set
 * up front instead.
 */
function validateKeyPath(key: string): string | null {
  const segments = key.split('.');
  // Descend through nested z.object shapes. We unwrap ZodDefault/ZodOptional
  // wrappers to reach the inner object at each level.
  let shape: Record<string, z.ZodTypeAny> | null = QairaConfig.shape;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (shape === null || !(seg in shape)) {
      return segments.slice(0, i + 1).join('.');
    }
    if (i === segments.length - 1) return null; // leaf reached, all known
    shape = innerObjectShape(shape[seg]!);
  }
  return null;
}

/** Edit distance between two short strings (for key suggestions). */
function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return row[b.length]!;
}

/**
 * The known key closest to a typo'd one (`llm.modle` → `llm.model`), or
 * null when nothing is close. Only the first unknown segment is corrected.
 */
function suggestKey(key: string): string | null {
  const segments = key.split('.');
  let shape: Record<string, z.ZodTypeAny> | null = QairaConfig.shape;
  for (let i = 0; i < segments.length && shape !== null; i++) {
    const seg = segments[i]!;
    if (seg in shape) {
      shape = innerObjectShape(shape[seg]!);
      continue;
    }
    let best: { name: string; distance: number } | null = null;
    for (const name of Object.keys(shape)) {
      const distance = editDistance(seg.toLowerCase(), name.toLowerCase());
      if (best === null || distance < best.distance) best = { name, distance };
    }
    if (best === null || best.distance > Math.max(2, Math.floor(seg.length / 3))) return null;
    return [...segments.slice(0, i), best.name, ...segments.slice(i + 1)].join('.');
  }
  return null;
}

/** ` — did you mean "x"?` for a typo'd key, else empty. */
function didYouMean(key: string): string {
  const suggestion = suggestKey(key);
  return suggestion !== null ? ` Did you mean "${suggestion}"?` : '';
}

/** Unwrap ZodDefault/ZodOptional/ZodNullable to the inner ZodObject's shape, or null. */
function innerObjectShape(schema: z.ZodTypeAny): Record<string, z.ZodTypeAny> | null {
  let s: z.ZodTypeAny = schema;
  // Peel wrapper types until we hit a ZodObject (or give up).
  for (let guard = 0; guard < 10; guard++) {
    const def = (s as { _def?: { typeName?: string; innerType?: z.ZodTypeAny } })._def;
    if (def?.typeName === 'ZodObject') {
      return (s as unknown as z.ZodObject<z.ZodRawShape>).shape;
    }
    if (def?.innerType !== undefined) {
      s = def.innerType;
      continue;
    }
    return null;
  }
  return null;
}

function writeKey(obj: Record<string, unknown>, key: string, value: unknown): void {
  const segments = key.split('.');
  let cursor: Record<string, unknown> = obj;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    const next = cursor[seg];
    if (next === undefined || next === null) {
      cursor[seg] = {};
      cursor = cursor[seg] as Record<string, unknown>;
      continue;
    }
    if (typeof next !== 'object' || Array.isArray(next)) {
      throw new Error(
        `cannot set ${key}: ${segments.slice(0, i + 1).join('.')} is currently ${typeof next === 'object' ? 'an array' : `a ${typeof next}`}, not an object.`,
      );
    }
    cursor = next as Record<string, unknown>;
  }
  cursor[segments[segments.length - 1]!] = value;
}

/**
 * Parse a CLI string value into a primitive: number | boolean |
 * string | array (comma-separated for primitive values) | parsed
 * JSON when it starts with { or [. Keeps the CLI's value-typing
 * predictable without a stringly-typed config.
 */
function coerceValue(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null') return null;
  // Bare numbers (and integer-looking).
  if (/^-?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
  if (/^-?\d+\.\d+$/.test(trimmed)) return Number.parseFloat(trimmed);
  // JSON literal.
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // Fall through to string.
    }
  }
  return raw;
}

// ── verb: get ─────────────────────────────────────────────────────

function getValue(
  configPath: string,
  opts: ConfigCommandOptions,
  writeOut: (s: string) => void,
): ConfigCommandResult {
  let raw: Record<string, unknown>;
  try {
    raw = readRawConfig(configPath);
  } catch (err) {
    return {
      exitCode: ExitCode.INTERNAL,
      error: { code: 'qaira.config.parse_failed', message: (err as Error).message },
    };
  }
  if (opts.key === undefined) {
    if (opts.json === true) {
      process.stdout.write(JSON.stringify(raw, null, 2) + '\n');
    } else {
      writeOut(yamlStringify(raw).trimEnd());
    }
    return { exitCode: ExitCode.SUCCESS, value: raw };
  }
  const value = readKey(raw, opts.key);
  // A key the schema doesn't know is a typo, not an unset value: suggesting
  // `config set <typo>` could only fail (OpenAI live run).
  const unknownPath = value === undefined ? validateKeyPath(opts.key) : null;
  if (unknownPath !== null) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.config.unknown_key',
        message: `unknown config key "${opts.key}" — "${unknownPath}" is not a recognized field.${didYouMean(opts.key)}`,
      },
    };
  }
  if (value === undefined) {
    // W11-T4 friction fix: a bare "key not found" leaves the user
    // staring at the message wondering what they were supposed to
    // type. Point them at the two commands that resolve it.
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.config.key_missing',
        message:
          `key "${opts.key}" is not set in ${configPath}.\n` +
          `Try: \`qaira config show\` to see all configured keys,\n` +
          `or:  \`qaira config set ${opts.key} <value>\` to add one.`,
      },
    };
  }
  if (opts.json === true) {
    process.stdout.write(JSON.stringify(value) + '\n');
  } else if (typeof value === 'object') {
    writeOut(yamlStringify(value).trimEnd());
  } else {
    writeOut(String(value));
  }
  return { exitCode: ExitCode.SUCCESS, value };
}

// ── verb: show ────────────────────────────────────────────────────

function showResolved(
  resolution: ConfigResolution,
  opts: ConfigCommandOptions,
  writeOut: (s: string) => void,
): ConfigCommandResult {
  if (!resolution.valid || resolution.config === undefined) {
    const first = resolution.diagnostics.find((diagnostic) => diagnostic.severity === 'error');
    return {
      exitCode: ExitCode.USER_ERROR,
      diagnostics: resolution.diagnostics,
      error: {
        code: 'qaira.config.invalid',
        // Not every error is a schema error in config.yaml (a missing profile,
        // say); the diagnostic names its own source (live test).
        message:
          first === undefined
            ? 'configuration could not be resolved'
            : first.kind === 'invalid'
              ? `configuration fails schema validation: ${first.message}`
              : first.message,
      },
    };
  }
  const resolved = resolution.config;
  // llm.models tiers are not routed, so with another provider they named
  // models that are never called (OpenAI live run): say which one is.
  const provider = resolved.llm.provider ?? 'anthropic';
  const effectiveModel = resolved.llm.model ?? defaultModelFor(provider);
  if (opts.json === true) {
    process.stdout.write(JSON.stringify(resolved, null, 2) + '\n');
  } else {
    writeOut(yamlStringify(resolved).trimEnd());
    writeOut(
      `# model in use: ${effectiveModel} (${provider}${resolved.llm.model === undefined ? ' default' : ''}); llm.models tiers are not used`,
    );
  }
  return {
    exitCode: ExitCode.SUCCESS,
    value: resolved,
    effectiveModel,
    diagnostics: resolution.diagnostics,
    explanations: resolution.explanations,
  };
}

// ── verb: validate ───────────────────────────────────────────────

function validateConfig(
  resolution: ConfigResolution,
  opts: ConfigCommandOptions,
  writeOut: (s: string) => void,
): ConfigCommandResult {
  const report = {
    valid: resolution.valid,
    diagnostics: resolution.diagnostics,
  };
  if (opts.json === true) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  else {
    for (const diagnostic of resolution.diagnostics) {
      writeOut(
        `${diagnostic.severity === 'error' ? '✗' : '⚠'} [${diagnostic.kind}] ${diagnostic.message}`,
      );
    }
    if (resolution.valid) {
      writeOut(
        resolution.diagnostics.length === 0
          ? '✓ config valid; no diagnostics'
          : `✓ config schema valid with ${resolution.diagnostics.length} warning${resolution.diagnostics.length === 1 ? '' : 's'}`,
      );
    }
  }

  if (!resolution.valid) {
    const first = resolution.diagnostics.find((diagnostic) => diagnostic.severity === 'error');
    return {
      exitCode: ExitCode.USER_ERROR,
      value: report,
      diagnostics: resolution.diagnostics,
      error: {
        code: 'qaira.config.invalid',
        message: first?.message ?? 'config.yaml fails schema validation',
      },
    };
  }
  return {
    exitCode: ExitCode.SUCCESS,
    value: report,
    diagnostics: resolution.diagnostics,
  };
}

// ── verb: explain ────────────────────────────────────────────────

function explainConfig(
  resolution: ConfigResolution,
  opts: ConfigCommandOptions,
  writeOut: (s: string) => void,
): ConfigCommandResult {
  if (!resolution.valid || resolution.config === undefined) {
    const first = resolution.diagnostics.find((diagnostic) => diagnostic.severity === 'error');
    return {
      exitCode: ExitCode.USER_ERROR,
      diagnostics: resolution.diagnostics,
      error: {
        code: 'qaira.config.invalid',
        message: first?.message ?? 'config.yaml fails schema validation',
      },
    };
  }

  const explanations =
    opts.key === undefined
      ? resolution.explanations
      : resolution.explanations.filter(
          (entry) => entry.path === opts.key || entry.path.startsWith(`${opts.key}.`),
        );
  // llm.model has no default value in the schema, so an unset key had no
  // explanation; say which model is in use and why (V6-25).
  if (explanations.length === 0 && opts.key === 'llm.model') {
    const provider = resolution.config.llm.provider ?? 'anthropic';
    explanations.push({
      path: 'llm.model',
      value: defaultModelFor(provider),
      layer: 'defaults',
      source: `not set: the ${provider} default model (llm.models tiers are not used)`,
    });
  }
  if (explanations.length === 0) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.config.key_missing',
        message: `key "${opts.key}" is not part of the resolved configuration.`,
      },
    };
  }

  const value = opts.key === undefined ? resolution.config : readKey(resolution.config, opts.key);
  const report = { value, explanations, diagnostics: resolution.diagnostics };
  if (opts.json === true) process.stdout.write(JSON.stringify(report, null, 2) + '\n');
  else {
    for (const entry of explanations) {
      writeOut(
        `${entry.path} = ${formatConfigValue(entry.value)} (${entry.layer}: ${entry.source})`,
      );
    }
  }
  return {
    exitCode: ExitCode.SUCCESS,
    value,
    diagnostics: resolution.diagnostics,
    explanations,
  };
}

function formatConfigValue(value: unknown): string {
  const formatted = JSON.stringify(value);
  return formatted === undefined ? String(value) : formatted;
}

// ── verb: set ─────────────────────────────────────────────────────

function setValue(
  configPath: string,
  opts: ConfigCommandOptions,
  writeOut: (s: string) => void,
): ConfigCommandResult {
  if (opts.key === undefined || opts.key.trim().length === 0) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.config.no_key',
        message: 'qaira config set requires a <key> argument.',
      },
    };
  }
  if (opts.value === undefined) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.config.no_value',
        message: 'qaira config set requires a <value> argument.',
      },
    };
  }

  // Project config cannot turn TRUST on (config-loader.ts refuses it), so writing it would be a
  // setting that silently never applies. Say where TRUST can come from instead.
  if (opts.key.trim() === 'mode' && opts.value.trim().toUpperCase() === 'TRUST') {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.config.trust_not_in_project',
        message:
          'TRUST cannot be set in .qaira/config.yaml: anyone who can change the repository ' +
          'could then make Qaira run and apply changes without asking. Pass --mode TRUST, or ' +
          'set it in QAIRA_CONFIG_OVERRIDES or an organization config (QAIRA_ORG_CONFIG).',
      },
    };
  }

  let raw: Record<string, unknown>;
  try {
    raw = readRawConfig(configPath);
  } catch (err) {
    return {
      exitCode: ExitCode.INTERNAL,
      error: { code: 'qaira.config.parse_failed', message: (err as Error).message },
    };
  }

  // Reject typo'd / unknown keys BEFORE writing. QairaConfig.parse() would
  // silently strip them (they'd persist in the file but never take effect),
  // so we validate the key path against the schema shape first.
  const unknownPath = validateKeyPath(opts.key);
  if (unknownPath !== null) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.config.unknown_key',
        message: `unknown config key "${opts.key}" — "${unknownPath}" is not a recognized field.${didYouMean(opts.key)} Run \`qaira config get\` to see valid keys.`,
      },
    };
  }

  const coerced = coerceValue(opts.value);
  try {
    writeKey(raw, opts.key, coerced);
  } catch (err) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: { code: 'qaira.config.set_failed', message: (err as Error).message },
    };
  }

  // Validate the merged config BEFORE writing — reject invalid VALUES
  // (e.g. a string where a number is required) rather than corrupting the
  // file. (Unknown KEYS were already rejected above by validateKeyPath.)
  // We persist `raw` (the sparse user config), not the parsed object, so
  // the file stays minimal instead of exploding to every default.
  try {
    QairaConfig.parse(raw);
  } catch (err) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.config.invalid',
        message: `set rejected — resulting config fails schema validation: ${formatIssues(err)}`,
      },
    };
  }

  // Preserve the editor association (including user-selected schema paths).
  // Other comments retain this command's existing normalization behavior.
  const schemaComment = readFileSync(configPath, 'utf-8').match(
    /^[ \t]*#[ \t]*yaml-language-server:[ \t]+\$schema=[^\r\n]+/m,
  )?.[0];
  writeFileSync(
    configPath,
    (schemaComment === undefined ? '' : schemaComment + '\n') + yamlStringify(raw),
  );
  writeOut(
    `✓ ${opts.key} set to ${typeof coerced === 'string' ? coerced : JSON.stringify(coerced)}`,
  );
  return { exitCode: ExitCode.SUCCESS, value: coerced };
}

// ── verb: edit ────────────────────────────────────────────────────

async function editConfig(
  configPath: string,
  opts: ConfigCommandOptions,
  writeOut: (s: string) => void,
): Promise<ConfigCommandResult> {
  const before = readFileSync(configPath, 'utf-8');

  // Test path: skip the editor spawn entirely and use the callback's
  // rewrite directly. Validates the rewritten text.
  if (opts.editForTests !== undefined) {
    const after = opts.editForTests(before);
    return validateAndWrite(configPath, after, writeOut);
  }

  const configured = opts.editor ?? process.env['VISUAL'] ?? process.env['EDITOR'];
  // Never open an editor nobody is there to close (live test: Notepad opened
  // and blocked under --non-interactive).
  if (opts.nonInteractive === true || (configured === undefined && process.stdin.isTTY !== true)) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.config.edit_non_interactive',
        message:
          'config edit needs an interactive terminal and an editor (set EDITOR or VISUAL). ' +
          'In scripts, use `qaira config set <key> <value>`.',
      },
    };
  }
  const editor = configured ?? (process.platform === 'win32' ? 'notepad' : 'vi');

  // The editor works on a copy; the config is replaced only when the edit is
  // valid (live test: a rejected edit was left in config.yaml).
  const draftPath = path.join(path.dirname(configPath), 'config.edit.yaml');
  writeFileSync(draftPath, before);
  // Through a shell so an EDITOR with arguments ("code --wait") works.
  const result = spawnSync(`${editor} "${draftPath}"`, { stdio: 'inherit', shell: true });
  if (result.error !== undefined) {
    rmSync(draftPath, { force: true });
    return {
      exitCode: ExitCode.INTERNAL,
      error: {
        code: 'qaira.config.editor_failed',
        message: `failed to spawn editor "${editor}": ${result.error.message}`,
      },
    };
  }
  if (result.status !== 0 && result.status !== null) {
    rmSync(draftPath, { force: true });
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.config.editor_aborted',
        message: `editor exited with status ${result.status}; config NOT changed.`,
      },
    };
  }

  const after = readFileSync(draftPath, 'utf-8');
  if (after === before) {
    rmSync(draftPath, { force: true });
    writeOut('✓ no changes (config left as-is).');
    return { exitCode: ExitCode.SUCCESS };
  }
  const saved = validateAndWrite(configPath, after, writeOut);
  if (saved.exitCode === ExitCode.SUCCESS) {
    rmSync(draftPath, { force: true });
    return saved;
  }
  const relDraft = path.relative(process.cwd(), draftPath);
  return {
    ...saved,
    error: {
      code: saved.error?.code ?? 'qaira.config.invalid',
      message: `${saved.error?.message ?? 'edit rejected'}\nconfig NOT changed; your edit is kept in ${relDraft}.`,
    },
  };
}

/** Zod issues as `path: message` lines instead of a raw JSON dump. */
function formatIssues(err: unknown): string {
  const issues = (err as { issues?: Array<{ path: Array<string | number>; message: string }> })
    .issues;
  if (!Array.isArray(issues)) return (err as Error).message;
  return issues
    .map((i) => `${i.path.length > 0 ? i.path.join('.') : '(root)'}: ${i.message}`)
    .join('; ');
}

function validateAndWrite(
  configPath: string,
  text: string,
  writeOut: (s: string) => void,
): ConfigCommandResult {
  let parsed: unknown;
  try {
    parsed = yamlParse(text);
  } catch (err) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.config.parse_failed',
        message: `edited file is not valid YAML: ${(err as Error).message}`,
      },
    };
  }
  try {
    QairaConfig.parse(parsed);
  } catch (err) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.config.invalid',
        message: `edited file fails schema validation: ${formatIssues(err)}`,
      },
    };
  }
  writeFileSync(configPath, text);
  writeOut('✓ config saved.');
  return { exitCode: ExitCode.SUCCESS };
}
