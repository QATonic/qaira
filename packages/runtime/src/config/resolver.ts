import { QairaConfig, type QairaConfig as QairaConfigValue } from '@qaira/shared';
import type { z } from 'zod';

export const CONFIG_LAYER_ORDER = [
  'organization',
  'repository',
  'profile',
  'environment',
  'cli',
] as const;

export type ConfigLayerKind = (typeof CONFIG_LAYER_ORDER)[number];
export type ConfigValueSource = 'defaults' | ConfigLayerKind;
export type ConfigDiagnosticKind = 'unknown' | 'ignored' | 'deprecated' | 'conflict' | 'invalid';

export interface ConfigLayer {
  kind: ConfigLayerKind;
  /** Stable, user-facing origin such as `.qaira/config.yaml`; never secret content. */
  source: string;
  value: unknown;
}

export interface ConfigDiagnostic {
  kind: ConfigDiagnosticKind;
  severity: 'warning' | 'error';
  path: string;
  message: string;
  layer?: ConfigLayerKind;
  source?: string;
}

export interface ConfigExplanation {
  path: string;
  value: unknown;
  layer: ConfigValueSource;
  source: string;
}

export interface ConfigResolution {
  valid: boolean;
  config?: QairaConfigValue;
  diagnostics: ConfigDiagnostic[];
  explanations: ConfigExplanation[];
}

type SchemaDef = {
  typeName?: string;
  innerType?: z.ZodTypeAny;
  type?: z.ZodTypeAny;
};

type ValueOrigin = Pick<ConfigExplanation, 'layer' | 'source'>;

/**
 * Tier-model values `qaira init` has written: the current default and the one
 * before v0.6. Neither counts as a customization of the ignored tier models.
 */
const DEFAULT_TIER_MODELS = new Set(['claude-sonnet-5-5', 'claude-sonnet-4-6']);

/**
 * Resolve typed configuration in the roadmap-defined precedence order.
 *
 * The function is deliberately filesystem- and environment-agnostic: callers decide which
 * organization, repository, profile, environment, and CLI layers exist. This keeps resolution
 * deterministic, testable, and safe for Doctor's read-only diagnostics.
 */
export function resolveConfigLayers(layers: readonly ConfigLayer[]): ConfigResolution {
  const diagnostics: ConfigDiagnostic[] = [];
  const origins = new Map<string, ValueOrigin>();
  const defaults = QairaConfig.parse({ version: 1 });
  let merged: unknown = cloneValue(defaults);

  recordOrigins(defaults, '', { layer: 'defaults', source: 'Qaira defaults' }, origins);

  const orderedLayers = layers
    .map((layer, index) => ({ layer, index }))
    .sort((a, b) => {
      const byKind =
        CONFIG_LAYER_ORDER.indexOf(a.layer.kind) - CONFIG_LAYER_ORDER.indexOf(b.layer.kind);
      return byKind === 0 ? a.index - b.index : byKind;
    })
    .map(({ layer }) => layer);

  for (const layer of orderedLayers) {
    collectUnknownPaths(QairaConfig, layer.value, '', layer, diagnostics);
    collectCompatibilityDiagnostics(layer, diagnostics);
    merged = mergeValues(merged, layer.value);
    recordOrigins(layer.value, '', { layer: layer.kind, source: layer.source }, origins);
  }

  collectConflictDiagnostics(orderedLayers, diagnostics);

  const parsed = QairaConfig.safeParse(merged);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const path = formatPath(issue.path);
      diagnostics.push({
        kind: 'invalid',
        severity: 'error',
        path,
        message: `${path}: ${issue.message}`,
      });
    }
    return {
      valid: false,
      diagnostics: sortDiagnostics(diagnostics),
      explanations: [],
    };
  }

  const resolvedLeaves = new Map<string, unknown>();
  flattenValue(parsed.data, '', resolvedLeaves);
  const explanations = [...resolvedLeaves.entries()]
    .map(([path, value]): ConfigExplanation => {
      const origin = origins.get(path) ?? { layer: 'defaults', source: 'Qaira defaults' };
      return { path, value, ...origin };
    })
    .sort((a, b) => a.path.localeCompare(b.path));

  return {
    valid: true,
    config: parsed.data,
    diagnostics: sortDiagnostics(diagnostics),
    explanations,
  };
}

function collectCompatibilityDiagnostics(
  layer: ConfigLayer,
  diagnostics: ConfigDiagnostic[],
): void {
  const tierValues = readPath(layer.value, 'llm.models');
  if (isPlainObject(tierValues)) {
    const customized = ['tier1', 'tier2', 'tier3'].some(
      (key) => tierValues[key] !== undefined && !DEFAULT_TIER_MODELS.has(String(tierValues[key])),
    );
    if (customized) {
      diagnostics.push({
        kind: 'ignored',
        severity: 'warning',
        path: 'llm.models',
        layer: layer.kind,
        source: layer.source,
        message:
          'llm.models tier values are accepted for compatibility but are not routed; use llm.model for the active model.',
      });
    }
  }

  // `telemetry` was removed (defect 9f); older `qaira init` wrote a block into
  // every config. Say what to do instead of calling it an unknown key.
  if (readPath(layer.value, 'telemetry') !== undefined) {
    diagnostics.push({
      kind: 'deprecated',
      severity: 'warning',
      path: 'telemetry',
      layer: layer.kind,
      source: layer.source,
      message:
        'telemetry was removed: Qaira sends no telemetry. Delete this block, or run `qaira config migrate --write`.',
    });
  }
}

function collectConflictDiagnostics(
  layers: readonly ConfigLayer[],
  diagnostics: ConfigDiagnostic[],
): void {
  const explicitModel = layers.some((layer) => readPath(layer.value, 'llm.model') !== undefined);
  const customizedTiers = layers.some((layer) => {
    const models = readPath(layer.value, 'llm.models');
    return (
      isPlainObject(models) &&
      ['tier1', 'tier2', 'tier3'].some(
        (key) => models[key] !== undefined && !DEFAULT_TIER_MODELS.has(String(models[key])),
      )
    );
  });
  if (explicitModel && customizedTiers) {
    diagnostics.push({
      kind: 'conflict',
      severity: 'warning',
      path: 'llm',
      message:
        'llm.model takes effect while customized llm.models tier values are ignored; remove the tier values to avoid ambiguity.',
    });
  }
}

/** Settings that existed and were removed; reported as deprecated, not unknown. */
const REMOVED_SETTINGS: ReadonlySet<string> = new Set(['telemetry']);

function collectUnknownPaths(
  schema: z.ZodTypeAny,
  value: unknown,
  path: string,
  layer: ConfigLayer,
  diagnostics: ConfigDiagnostic[],
): void {
  const unwrapped = unwrapSchema(schema);
  const def = unwrapped._def as SchemaDef;

  if (def.typeName === 'ZodObject' && isPlainObject(value)) {
    const shape = (unwrapped as unknown as z.ZodObject<z.ZodRawShape>).shape;
    for (const key of Object.keys(value).sort()) {
      const childPath = path.length === 0 ? key : `${path}.${key}`;
      const childSchema = shape[key];
      // Removed settings get their own "deprecated" diagnostic instead.
      if (childSchema === undefined && REMOVED_SETTINGS.has(childPath)) continue;
      if (childSchema === undefined) {
        diagnostics.push({
          kind: 'unknown',
          severity: 'warning',
          path: childPath,
          layer: layer.kind,
          source: layer.source,
          message: `${childPath} is unknown and will be ignored.`,
        });
        continue;
      }
      collectUnknownPaths(childSchema, value[key], childPath, layer, diagnostics);
    }
    return;
  }

  if (def.typeName === 'ZodArray' && Array.isArray(value) && def.type !== undefined) {
    value.forEach((entry, index) => {
      collectUnknownPaths(def.type!, entry, `${path}[${index}]`, layer, diagnostics);
    });
  }
}

function unwrapSchema(schema: z.ZodTypeAny): z.ZodTypeAny {
  let current = schema;
  for (let guard = 0; guard < 10; guard++) {
    const def = current._def as SchemaDef;
    if (def.innerType === undefined) return current;
    current = def.innerType;
  }
  return current;
}

function mergeValues(base: unknown, override: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(override)) return cloneValue(override);
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    result[key] = key in result ? mergeValues(result[key], value) : cloneValue(value);
  }
  return result;
}

function cloneValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => cloneValue(entry));
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, cloneValue(entry)]),
    );
  }
  return value;
}

function recordOrigins(
  value: unknown,
  path: string,
  origin: ValueOrigin,
  origins: Map<string, ValueOrigin>,
): void {
  if (isPlainObject(value)) {
    for (const [key, entry] of Object.entries(value)) {
      recordOrigins(entry, path.length === 0 ? key : `${path}.${key}`, origin, origins);
    }
    return;
  }
  if (path.length > 0) origins.set(path, origin);
}

function flattenValue(value: unknown, path: string, leaves: Map<string, unknown>): void {
  if (isPlainObject(value)) {
    for (const [key, entry] of Object.entries(value)) {
      flattenValue(entry, path.length === 0 ? key : `${path}.${key}`, leaves);
    }
    return;
  }
  if (path.length > 0) leaves.set(path, value);
}

function readPath(value: unknown, path: string): unknown {
  let cursor = value;
  for (const segment of path.split('.')) {
    if (!isPlainObject(cursor)) return undefined;
    cursor = cursor[segment];
  }
  return cursor;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function formatPath(path: readonly (string | number)[]): string {
  if (path.length === 0) return '<root>';
  return path.reduce<string>(
    (result, segment) =>
      typeof segment === 'number'
        ? `${result}[${segment}]`
        : result
          ? `${result}.${segment}`
          : segment,
    '',
  );
}

function sortDiagnostics(diagnostics: ConfigDiagnostic[]): ConfigDiagnostic[] {
  return [...diagnostics].sort((a, b) => {
    const bySeverity = Number(a.severity === 'warning') - Number(b.severity === 'warning');
    if (bySeverity !== 0) return bySeverity;
    const byPath = a.path.localeCompare(b.path);
    if (byPath !== 0) return byPath;
    return a.kind.localeCompare(b.kind);
  });
}
