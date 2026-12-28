import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parse as yamlParse } from 'yaml';

import {
  resolveConfigLayers,
  withholdFromChildProcesses,
  type ConfigDiagnostic,
  type ConfigLayer,
  type ConfigLayerKind,
  type ConfigResolution,
} from '@qaira/runtime';
import { Mode, type QairaConfig } from '@qaira/shared';

export interface ConfigSelection {
  /** Organization policy file. Defaults to QAIRA_ORG_CONFIG when set. */
  organizationConfigPath?: string;
  /** Additional repository config with higher precedence than .qaira/config.yaml. */
  configPath?: string;
  /** Named profile under .qaira/profiles. Defaults to QAIRA_PROFILE when set. */
  profile?: string;
  /** Values supplied directly by the invoking CLI command. */
  cliOverrides?: Record<string, unknown>;
  /** Test seam; production callers use process.env. */
  env?: NodeJS.ProcessEnv;
}

export interface LoadedConfig extends ConfigResolution {
  config?: QairaConfig;
  layers: ConfigLayer[];
  profile?: string;
}

const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Discover and resolve Qaira configuration without mutating the filesystem.
 *
 * Precedence is defaults, organization, repository, profile, environment, then CLI.
 * Secret values are deliberately absent from the config schema and remain in their
 * provider-specific environment variables.
 */
export function loadQairaConfig(cwd: string, selection: ConfigSelection = {}): LoadedConfig {
  const root = path.resolve(cwd);
  const env = selection.env ?? process.env;
  const layers: ConfigLayer[] = [];
  const discoveryDiagnostics: ConfigDiagnostic[] = [];

  const organizationPath = selection.organizationConfigPath ?? nonBlank(env['QAIRA_ORG_CONFIG']);
  if (organizationPath !== undefined) {
    addFileLayer(
      layers,
      discoveryDiagnostics,
      'organization',
      resolveFrom(root, organizationPath),
      organizationPath,
      true,
    );
  }

  const repositoryPath = path.join(root, '.qaira', 'config.yaml');
  addFileLayer(
    layers,
    discoveryDiagnostics,
    'repository',
    repositoryPath,
    '.qaira/config.yaml',
    false,
  );

  if (selection.configPath !== undefined) {
    addFileLayer(
      layers,
      discoveryDiagnostics,
      'repository',
      resolveFrom(root, selection.configPath),
      selection.configPath,
      true,
    );
  }

  const profile = selection.profile ?? nonBlank(env['QAIRA_PROFILE']);
  if (profile !== undefined) {
    if (!PROFILE_NAME.test(profile)) {
      discoveryDiagnostics.push({
        kind: 'invalid',
        severity: 'error',
        path: 'profile',
        layer: 'profile',
        source: profile,
        message: 'profile names may contain only letters, numbers, dots, underscores, and hyphens.',
      });
    } else {
      const profilePath = path.join(root, '.qaira', 'profiles', `${profile}.yaml`);
      addFileLayer(
        layers,
        discoveryDiagnostics,
        'profile',
        profilePath,
        `.qaira/profiles/${profile}.yaml`,
        true,
      );
    }
  }

  const environmentJson = nonBlank(env['QAIRA_CONFIG_OVERRIDES']);
  if (environmentJson !== undefined) {
    try {
      const value = JSON.parse(environmentJson) as unknown;
      if (!isObject(value)) throw new Error('expected a JSON object');
      pushNormalizedLayer(
        layers,
        discoveryDiagnostics,
        'environment',
        'QAIRA_CONFIG_OVERRIDES',
        value,
      );
    } catch (error) {
      discoveryDiagnostics.push({
        kind: 'invalid',
        severity: 'error',
        path: 'environment',
        layer: 'environment',
        source: 'QAIRA_CONFIG_OVERRIDES',
        message: `QAIRA_CONFIG_OVERRIDES is invalid: ${(error as Error).message}`,
      });
    }
  }

  if (selection.cliOverrides !== undefined && Object.keys(selection.cliOverrides).length > 0) {
    pushNormalizedLayer(layers, discoveryDiagnostics, 'cli', 'CLI flags', selection.cliOverrides);
  }

  const resolution = refuseProjectTrust(resolveConfigLayers(layers), layers);
  const diagnostics = [...discoveryDiagnostics, ...resolution.diagnostics].sort(compareDiagnostics);
  return {
    ...resolution,
    valid: resolution.valid && discoveryDiagnostics.every((entry) => entry.severity !== 'error'),
    diagnostics,
    layers,
    ...(profile === undefined ? {} : { profile }),
  };
}

/** Layers that live inside the project, so anyone who can change the repository controls them. */
const PROJECT_LAYERS: ReadonlySet<ConfigLayerKind> = new Set(['repository', 'profile']);

/**
 * TRUST runs generated tests and applies changes without asking. A cloned repository must not be
 * able to switch that on for whoever runs Qaira in it, so `mode: TRUST` from `.qaira/config.yaml`
 * or a profile file is ignored: the mode falls back to the next layer the user controls
 * (organization config, `QAIRA_CONFIG_OVERRIDES`, CLI) or the LITE default. `--mode TRUST` still
 * works, because commands apply their flag over the configured mode.
 */
function refuseProjectTrust(
  resolution: ConfigResolution,
  layers: readonly ConfigLayer[],
): ConfigResolution {
  const config = resolution.config;
  const explained = resolution.explanations.find((entry) => entry.path === 'mode');
  if (
    config === undefined ||
    config.mode !== 'TRUST' ||
    explained === undefined ||
    explained.layer === 'defaults' ||
    !PROJECT_LAYERS.has(explained.layer)
  ) {
    return resolution;
  }
  let fallback: { mode: QairaConfig['mode']; layer: ConfigLayer | null } = {
    mode: 'LITE',
    layer: null,
  };
  for (const layer of layers) {
    if (PROJECT_LAYERS.has(layer.kind) || !isObject(layer.value)) continue;
    const parsed = Mode.safeParse(layer.value['mode']);
    if (parsed.success) fallback = { mode: parsed.data, layer };
  }
  return {
    ...resolution,
    config: { ...config, mode: fallback.mode },
    explanations: resolution.explanations.map((entry) =>
      entry.path === 'mode'
        ? {
            path: 'mode',
            value: fallback.mode,
            layer: fallback.layer?.kind ?? 'defaults',
            source: fallback.layer?.source ?? 'Qaira defaults',
          }
        : entry,
    ),
    diagnostics: [
      ...resolution.diagnostics,
      {
        kind: 'ignored',
        severity: 'warning',
        path: 'mode',
        layer: explained.layer,
        source: explained.source,
        message:
          `mode: TRUST in ${explained.source} is ignored; using ${fallback.mode}. Project config ` +
          'cannot turn on TRUST, which runs and applies changes without asking. Pass --mode TRUST, ' +
          'or set it in QAIRA_CONFIG_OVERRIDES or your organization config.',
      },
    ],
  };
}

/** Load the best valid partial resolution and visibly warn on configuration errors. */
export function loadCommandConfig(cwd: string, selection: ConfigSelection = {}): QairaConfig {
  const loaded = loadCommandConfigResolution(cwd, selection);
  return loaded.config ?? resolveConfigLayers([]).config!;
}

/** Resolve command configuration while retaining provenance for command-specific defaults. */
export function loadCommandConfigResolution(
  cwd: string,
  selection: ConfigSelection = {},
): LoadedConfig {
  const loaded = loadQairaConfig(cwd, selection);
  const errors = loaded.diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
  if (errors.length > 0) {
    process.stderr.write(
      `⚠ Qaira configuration has ${errors.length} error${errors.length === 1 ? '' : 's'}; ` +
        `using the valid resolved values. Run \`qaira config validate\`.\n`,
    );
  }
  const refusedTrust = loaded.diagnostics.find(
    (diagnostic) => diagnostic.path === 'mode' && diagnostic.kind === 'ignored',
  );
  if (refusedTrust !== undefined) process.stderr.write(`⚠ ${refusedTrust.message}\n`);
  if (loaded.config !== undefined) withholdConfiguredSecrets(loaded.config);
  return loaded;
}

/**
 * Keep the credentials this config names out of every Playwright, capture and axe child
 * process, on top of the well-known names `capturedChildEnv` always withholds: a renamed
 * provider key (`llm.apiKeyEnv`) and the evidence signing key.
 */
function withholdConfiguredSecrets(config: QairaConfig): void {
  const names = [config.evidence.signing.privateKeyEnv];
  if (config.llm.apiKeyEnv !== undefined) names.push(config.llm.apiKeyEnv);
  withholdFromChildProcesses(names);
}

function addFileLayer(
  layers: ConfigLayer[],
  diagnostics: ConfigDiagnostic[],
  kind: 'organization' | 'repository' | 'profile',
  filePath: string,
  source: string,
  required: boolean,
): void {
  if (!existsSync(filePath)) {
    if (required) {
      diagnostics.push({
        kind: 'invalid',
        severity: 'error',
        path: kind,
        layer: kind,
        source,
        message: `${kind} configuration was selected but does not exist: ${filePath}`,
      });
    }
    return;
  }
  try {
    const value = yamlParse(readFileSync(filePath, 'utf-8')) as unknown;
    if (!isObject(value)) throw new Error('expected a YAML object');
    pushNormalizedLayer(layers, diagnostics, kind, source, value);
  } catch (error) {
    diagnostics.push({
      kind: 'invalid',
      severity: 'error',
      path: kind,
      layer: kind,
      source,
      message: `${source} could not be parsed: ${(error as Error).message}`,
    });
  }
}

function pushNormalizedLayer(
  layers: ConfigLayer[],
  diagnostics: ConfigDiagnostic[],
  kind: ConfigLayerKind,
  source: string,
  value: Record<string, unknown>,
): void {
  const normalized = cloneObject(value);
  const testing = isObject(normalized['testing']) ? cloneObject(normalized['testing']) : {};
  let testingChanged = false;

  const paths = isObject(normalized['paths']) ? cloneObject(normalized['paths']) : undefined;
  if (paths?.['testDir'] !== undefined) {
    migrateLegacyValue(
      testing,
      'testDir',
      paths['testDir'],
      'paths.testDir',
      'testing.testDir',
      kind,
      source,
      diagnostics,
    );
    delete paths['testDir'];
    if (Object.keys(paths).length === 0) delete normalized['paths'];
    else normalized['paths'] = paths;
    testingChanged = true;
  }

  const legacyTest = isObject(normalized['test']) ? cloneObject(normalized['test']) : undefined;
  for (const key of [
    'framework',
    'testDir',
    'locatorPreference',
    'pomMode',
    'domainSensitivity',
    'testIdAttribute',
    'groundLocators',
    'groundCaptureTimeoutMs',
  ]) {
    if (legacyTest?.[key] === undefined) continue;
    migrateLegacyValue(
      testing,
      key,
      legacyTest[key],
      `test.${key}`,
      `testing.${key}`,
      kind,
      source,
      diagnostics,
    );
    delete legacyTest[key];
    testingChanged = true;
  }
  if (legacyTest !== undefined) {
    if (Object.keys(legacyTest).length === 0) delete normalized['test'];
    else normalized['test'] = legacyTest;
  }
  if (testingChanged) normalized['testing'] = testing;
  layers.push({ kind, source, value: normalized });
}

function migrateLegacyValue(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
  oldPath: string,
  newPath: string,
  layer: ConfigLayerKind,
  source: string,
  diagnostics: ConfigDiagnostic[],
): void {
  const ignored = target[key] !== undefined;
  if (!ignored) target[key] = value;
  diagnostics.push({
    kind: 'deprecated',
    severity: 'warning',
    path: oldPath,
    layer,
    source,
    message: ignored
      ? `${oldPath} is deprecated and ignored because ${newPath} is also set.`
      : `${oldPath} is deprecated; use ${newPath}. The value was mapped for this run.`,
  });
}

function cloneObject(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, cloneEntry(entry)]));
}

function cloneEntry(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => cloneEntry(entry));
  return isObject(value) ? cloneObject(value) : value;
}

function resolveFrom(cwd: string, candidate: string): string {
  return path.isAbsolute(candidate) ? candidate : path.resolve(cwd, candidate);
}

function nonBlank(value: string | undefined): string | undefined {
  return value !== undefined && value.trim().length > 0 ? value.trim() : undefined;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function compareDiagnostics(a: ConfigDiagnostic, b: ConfigDiagnostic): number {
  return (
    a.path.localeCompare(b.path) ||
    a.kind.localeCompare(b.kind) ||
    (a.source ?? '').localeCompare(b.source ?? '')
  );
}
