import { isDeepStrictEqual } from 'node:util';

import { resolveConfigLayers, type ConfigDiagnostic, type ConfigExplanation } from '@qaira/runtime';

import { loadQairaConfig, type LoadedConfig } from './config-loader.js';
import type { ConfigCommandOptions, ConfigCommandResult } from './commands/config.js';
import { ExitCode } from './exit-codes.js';

type ConfigOrigin = Pick<ConfigExplanation, 'layer' | 'source'>;

export type ConfigDifference = {
  path: string;
  kind: 'added' | 'removed' | 'changed';
  before?: ConfigOrigin;
  after?: ConfigOrigin;
};

export type ConfigDiffDiagnostic = ConfigDiagnostic & { side: 'baseline' | 'target' };

export type ConfigDiffReport = {
  baseline: { kind: 'defaults' } | { kind: 'profile'; profile: string };
  target: { kind: 'resolved'; profile?: string };
  valuesRedacted: true;
  changed: boolean;
  differences: ConfigDifference[];
  diagnostics: ConfigDiffDiagnostic[];
};

/**
 * Compare resolved settings without publishing values or mutating configuration.
 * A profile baseline keeps every other selected layer, including environment/CLI overrides,
 * so both sides describe the same invocation context with only the profile changed.
 */
export function runConfigDiff(
  cwd: string,
  target: LoadedConfig,
  opts: ConfigCommandOptions,
  writeOut: (line: string) => void,
): ConfigCommandResult {
  const baseline =
    opts.againstProfile === undefined
      ? resolveConfigLayers([])
      : loadQairaConfig(cwd, { ...opts.configSelection, profile: opts.againstProfile });
  const diagnostics = [
    ...publicDiagnostics(baseline.diagnostics, 'baseline'),
    ...publicDiagnostics(target.diagnostics, 'target'),
  ];

  if (!baseline.valid || !target.valid) {
    // Name the actual problem, e.g. a profile that doesn't exist (OpenAI live
    // run: `--against-profile nope` read "Cannot compare invalid configuration").
    // Public (redacted) diagnostics only: raw ones can echo setting values.
    const first = diagnostics.find((diagnostic) => diagnostic.severity === 'error');
    return {
      exitCode: ExitCode.USER_ERROR,
      diagnostics,
      error: {
        code: 'qaira.config.invalid',
        message:
          `Cannot compare invalid configuration${first !== undefined ? `: ${first.message}` : ''}. ` +
          'Run `qaira config validate` with the corresponding selectors.',
      },
    };
  }

  const before = new Map(baseline.explanations.map((entry) => [entry.path, entry]));
  const after = new Map(target.explanations.map((entry) => [entry.path, entry]));
  const paths = [...new Set([...before.keys(), ...after.keys()])]
    .filter((key) => opts.key === undefined || key === opts.key || key.startsWith(`${opts.key}.`))
    .sort();
  if (paths.length === 0 && opts.key !== undefined) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.config.key_missing',
        message: 'The selected key is not present in either resolved configuration.',
      },
    };
  }

  const differences: ConfigDifference[] = [];
  for (const key of paths) {
    const previous = before.get(key);
    const current = after.get(key);
    // Arrays are atomic resolved leaves; object key order is not a value change.
    if (
      previous !== undefined &&
      current !== undefined &&
      isDeepStrictEqual(previous.value, current.value)
    ) {
      continue;
    }
    differences.push({
      path: key,
      kind: previous === undefined ? 'added' : current === undefined ? 'removed' : 'changed',
      ...(previous === undefined ? {} : { before: origin(previous) }),
      ...(current === undefined ? {} : { after: origin(current) }),
    });
  }

  const report: ConfigDiffReport = {
    baseline:
      opts.againstProfile === undefined
        ? { kind: 'defaults' }
        : { kind: 'profile', profile: opts.againstProfile },
    target: {
      kind: 'resolved',
      ...(target.profile === undefined ? {} : { profile: target.profile }),
    },
    valuesRedacted: true,
    changed: differences.length > 0,
    differences,
    diagnostics,
  };
  if (opts.json === true) {
    if (opts.quiet !== true) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    writeOut(
      'Configuration diff: baseline -> active resolution (values redacted; no files changed)',
    );
    for (const entry of differences) {
      writeOut(
        `${entry.kind} ${entry.path}: ${formatOrigin(entry.before)} -> ${formatOrigin(entry.after)}`,
      );
    }
    if (differences.length === 0) writeOut('No configuration value differences.');
    for (const diagnostic of diagnostics) {
      writeOut(`[${diagnostic.side}/${diagnostic.kind}] ${diagnostic.message}`);
    }
  }
  return { exitCode: ExitCode.SUCCESS, value: report, diagnostics };
}

function origin(entry: ConfigExplanation): ConfigOrigin {
  return { layer: entry.layer, source: entry.source };
}

function formatOrigin(value: ConfigOrigin | undefined): string {
  return value === undefined ? '(absent)' : `${value.layer}: ${value.source}`;
}

function publicDiagnostics(
  diagnostics: ConfigDiagnostic[],
  side: ConfigDiffDiagnostic['side'],
): ConfigDiffDiagnostic[] {
  // YAML/JSON parsers and schema validators can embed offending values in messages.
  // Keep actionable locations/kinds, but never forward those messages to the diff report.
  return diagnostics.map((entry) => ({
    kind: entry.kind,
    severity: entry.severity,
    path: entry.path,
    ...(entry.layer === undefined ? {} : { layer: entry.layer }),
    ...(entry.source === undefined ? {} : { source: entry.source }),
    side,
    // The source is a file path, never a value, so it is safe to name (a
    // missing profile is otherwise unidentifiable, OpenAI live run).
    message: `${entry.path}: ${entry.kind} configuration setting${entry.source === undefined ? '' : ` (${entry.source})`}; use config validate for details.`,
  }));
}
