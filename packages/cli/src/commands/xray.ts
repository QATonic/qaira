import path from 'node:path';
import { existsSync } from 'node:fs';
import {
  Storage,
  NetRunsRepository,
  NetRequestsRepository,
  NetVolatilityRepository,
} from '@qaira/runtime';
import { BaselineSelector, buildRunGraph, diffGraphs } from '@qaira/runtime/xray';
import type { NetRunRow, NetRequestRow } from '@qaira/shared';
import { ExitCode } from '../exit-codes.js';

// `qaira xray show|diff|baseline|volatility` — inspect captured network traffic
// and divergences. show = per-step causal graph; diff = run-vs-run/baseline;
// baseline = pin/clear; volatility = inspect/reset the learned contract.

export type XrayVerb = 'show' | 'diff' | 'baseline' | 'volatility';

export interface XrayCommandOptions {
  verb: XrayVerb;
  cwd?: string;
  /** `show`: run|workflow id. `diff`: runA. `baseline`/`volatility`: testId. */
  target?: string;
  /** `diff`: runB. When omitted, diff runA against its baseline. */
  target2?: string;
  /** `baseline`: 'set'|'clear'. `volatility`: 'show'|'reset'. Default: show/set. */
  sub?: string;
  json?: boolean;
  quiet?: boolean;
  /** Test seam. */
  storage?: Storage;
}

export interface XrayCommandResult {
  exitCode: ExitCode;
  runs?: Array<{ run: NetRunRow; requests: NetRequestRow[] }>;
  diff?: ReturnType<typeof diffGraphs> & { runA: string; runB: string };
  baseline?: { action: 'set' | 'clear'; run: NetRunRow };
  volatility?: {
    action: 'show' | 'reset';
    target?: string;
    cleared?: number;
    rows?: ReturnType<NetVolatilityRepository['listByTest']>;
  };
  error?: { code: string; message: string };
}

function write(s: string): void {
  process.stdout.write(s.endsWith('\n') ? s : s + '\n');
}

function userError(code: string, message: string): XrayCommandResult {
  return { exitCode: ExitCode.USER_ERROR, error: { code, message } };
}

/** Group a run's requests by step for the causal-graph view. */
function renderRun(run: NetRunRow, requests: NetRequestRow[]): string {
  const lines: string[] = [];
  const greenMark = run.isGreen ? '✓ green' : '· not-green';
  const baseMark = run.isBaseline ? '  ★ baseline' : '';
  lines.push('');
  lines.push(`▸ ${run.testId}`);
  lines.push(
    `  run ${run.runId}  ·  ${run.browser} (tier ${run.tier})  ·  ${run.captureLevel}  ·  ${greenMark}${baseMark}  ·  ${requests.length} requests`,
  );

  const byStep = new Map<string, NetRequestRow[]>();
  for (const r of requests) {
    const key = r.stepId ?? '(background)';
    const list = byStep.get(key) ?? [];
    list.push(r);
    byStep.set(key, list);
  }
  for (const [stepKey, reqs] of byStep) {
    const stepLabel = stepKey === '(background)' ? 'background / setup' : `step ${stepKey}`;
    lines.push(`    ${stepLabel}`);
    for (const r of reqs) {
      const status =
        r.status === null ? (r.errorText ? `ERR ${r.errorText}` : '—') : String(r.status);
      const flag = statusFlag(r);
      const gql = r.gqlOperation ? ` {gql:${r.gqlOperation}}` : '';
      lines.push(
        `      ${flag}${r.method.padEnd(5)} ${status.padEnd(14)} ${r.identityKey.split('|').slice(1).join(' ')}${gql}  [${r.attribution}]`,
      );
    }
  }
  return lines.join('\n');
}

function statusFlag(r: NetRequestRow): string {
  if (r.errorText) return '✗ ';
  if (typeof r.status === 'number' && r.status >= 400) return '✗ ';
  return '  ';
}

export async function runXray(opts: XrayCommandOptions): Promise<XrayCommandResult> {
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const qairaDir = path.join(cwd, '.qaira');
  if (!existsSync(qairaDir) && opts.storage === undefined) {
    return userError(
      'qaira.xray.not_initialized',
      `${cwd} is not a Qaira project — run \`qaira init\` first.`,
    );
  }

  const ownsStorage = opts.storage === undefined;
  const storage =
    opts.storage ?? Storage.open(path.join(qairaDir, 'workflows.db'), { skipMigrations: false });
  try {
    switch (opts.verb) {
      case 'show':
        return showVerb(storage, opts);
      case 'diff':
        return diffVerb(storage, opts);
      case 'baseline':
        return baselineVerb(storage, opts);
      case 'volatility':
        return volatilityVerb(storage, opts);
      default:
        return userError('qaira.xray.unknown_verb', `Unknown xray verb: ${String(opts.verb)}`);
    }
  } finally {
    if (ownsStorage) storage.close();
  }
}

/**
 * The captures a target names: one capture id, a workflow id, or the
 * execution run id `qaira run` prints ("Run <id>") — that run's captures
 * (live test H7: the printed id was rejected).
 */
function capturesFor(storage: Storage, target: string): NetRunRow[] {
  const netRuns = new NetRunsRepository(storage.db);
  const single = netRuns.findById(target);
  if (single !== null) return [single];
  const byWorkflow = netRuns.listByWorkflow(target);
  if (byWorkflow.length > 0) return byWorkflow;
  const exec = storage.db
    .prepare('SELECT workflow_id, started_at, finished_at FROM runs WHERE id = ?')
    .get(target) as
    | { workflow_id: string; started_at: string; finished_at: string | null }
    | undefined;
  if (exec === undefined) return [];
  const all = netRuns.listByWorkflow(exec.workflow_id);
  // A workflow can run tests more than once (a heal re-check); keep this run's.
  const own = all.filter(
    (r) =>
      r.startedAt >= exec.started_at &&
      (exec.finished_at === null || r.startedAt <= exec.finished_at),
  );
  return own.length > 0 ? own : all;
}

/**
 * Resolve a target to ONE capture. A run or workflow that captured several
 * tests resolves to the capture of `sameTestAs` when given (so `diff <run>
 * <run>` compares the same test), else it is ambiguous and the error lists
 * the capture ids (OpenAI live run: the printed run id failed as diff's
 * second argument and for `baseline set`).
 */
function oneCapture(
  storage: Storage,
  target: string,
  verbUsage: string,
  sameTestAs?: NetRunRow,
): { run: NetRunRow } | { error: XrayCommandResult } {
  const matches = capturesFor(storage, target);
  if (matches.length === 0) {
    return {
      error: userError('qaira.xray.run_not_found', `No captured run with id "${target}".`),
    };
  }
  const same =
    sameTestAs !== undefined
      ? matches.filter((r) => r.testId === sameTestAs.testId && r.browser === sameTestAs.browser)
      : matches;
  if (same.length === 1) return { run: same[0]! };
  if (matches.length === 1) return { run: matches[0]! };
  return {
    error: userError(
      'qaira.xray.ambiguous_run',
      `"${target}" captured ${matches.length} tests; pick one of them:\n` +
        matches.map((r) => `  qaira xray ${verbUsage} ${r.runId}   # ${r.testId}`).join('\n'),
    ),
  };
}

/** Whether `target` is an execution run id (the "Run <id>" `qaira run` prints). */
function isExecutionRun(storage: Storage, target: string): boolean {
  return storage.db.prepare('SELECT 1 FROM runs WHERE id = ?').get(target) !== undefined;
}

/** The newest capture's workflow id, for `xray show` with no target. */
function latestCaptureWorkflow(storage: Storage): string | null {
  const row = storage.db
    .prepare('SELECT workflow_id AS id FROM net_runs ORDER BY started_at DESC, run_id DESC LIMIT 1')
    .get() as { id: string } | undefined;
  return row?.id ?? null;
}

// ── show ──────────────────────────────────────────────────────────────

function showVerb(storage: Storage, opts: XrayCommandOptions): XrayCommandResult {
  const netRequests = new NetRequestsRepository(storage.db);

  // No target: the latest capture (OpenAI live run).
  const target = opts.target ?? latestCaptureWorkflow(storage) ?? undefined;
  const runs: NetRunRow[] = target !== undefined ? capturesFor(storage, target) : [];
  if (runs.length === 0) {
    if (opts.target !== undefined && isExecutionRun(storage, opts.target)) {
      return userError(
        'qaira.xray.no_capture',
        `Run ${opts.target} recorded no browser traffic. xray captures what pages request; ` +
          'API tests that call the `request` fixture directly are not captured.',
      );
    }
    const hint = opts.target ? ` for "${opts.target}"` : '';
    return userError(
      'qaira.xray.no_capture',
      `No xray capture found${hint}. Run \`qaira run --xray\` first, then \`qaira xray show <runId|workflowId>\`.`,
    );
  }

  const captures = runs.map((run) => ({ run, requests: netRequests.listByRun(run.runId) }));
  if (opts.json === true) {
    write(JSON.stringify(captures, null, 2));
    return { exitCode: ExitCode.SUCCESS, runs: captures };
  }
  if (opts.quiet !== true) {
    write(`xray capture — ${runs.length} run(s)`);
    for (const run of runs) write(renderRun(run, netRequests.listByRun(run.runId)));
    write('');
  }
  return { exitCode: ExitCode.SUCCESS, runs: captures };
}

// ── diff ──────────────────────────────────────────────────────────────

function diffVerb(storage: Storage, opts: XrayCommandOptions): XrayCommandResult {
  const netRequests = new NetRequestsRepository(storage.db);
  const volatility = new NetVolatilityRepository(storage.db);
  const baselines = new BaselineSelector(storage.db);

  if (opts.target === undefined) {
    return userError(
      'qaira.xray.diff_usage',
      'Usage: qaira xray diff <runA> [runB]. Omit runB to diff against the baseline.',
    );
  }
  const matches = capturesFor(storage, opts.target);
  if (matches.length === 0) {
    return userError('qaira.xray.run_not_found', `No captured run with id "${opts.target}".`);
  }
  if (matches.length > 1) {
    return userError(
      'qaira.xray.ambiguous_run',
      `"${opts.target}" captured ${matches.length} tests; diff one of them:\n` +
        matches.map((r) => `  qaira xray diff ${r.runId}   # ${r.testId}`).join('\n'),
    );
  }
  const runA = matches[0]!;

  // runB: explicit, else the baseline for runA's (test, browser).
  let runB: NetRunRow | null;
  if (opts.target2 !== undefined) {
    const resolved = oneCapture(storage, opts.target2, `diff ${runA.runId}`, runA);
    if ('error' in resolved) return resolved.error;
    runB = resolved.run;
  } else {
    runB = baselines.select(runA.testId, runA.browser, runA.runId);
    if (runB === null) {
      return userError(
        'qaira.xray.no_baseline',
        `No baseline (green run) for "${runA.testId}" yet — pass an explicit second run, or capture a green run first.`,
      );
    }
  }

  const runGraph = buildRunGraph(netRequests.listByRun(runA.runId));
  const baseGraph = buildRunGraph(netRequests.listByRun(runB.runId));
  const result = diffGraphs(runGraph, baseGraph, {
    volatility: volatility.listByTest(runA.testId),
    uiPassed: runA.isGreen,
  });

  const diff = { runA: runA.runId, runB: runB.runId, ...result };
  if (opts.json === true) {
    write(JSON.stringify(diff, null, 2));
    return { exitCode: ExitCode.SUCCESS, diff };
  }
  if (opts.quiet !== true) {
    write(`xray diff — ${runA.runId} vs ${runB.runId} (${runA.testId})`);
    if (result.divergences.length === 0) {
      write('  ✓ no divergences — backend contract matches the baseline.');
    } else {
      for (const d of result.divergences) {
        const glyph = d.failSignal ? '✗' : '⚠';
        write(`  ${glyph} [${d.diffClass}] ${d.detail}  {${d.attribution}}`);
      }
    }
    write('');
  }
  return { exitCode: ExitCode.SUCCESS, diff };
}

// ── baseline ──────────────────────────────────────────────────────────

function baselineVerb(storage: Storage, opts: XrayCommandOptions): XrayCommandResult {
  const baselines = new BaselineSelector(storage.db);
  const sub = opts.sub ?? 'set';

  if (sub === 'set') {
    if (opts.target === undefined) {
      return userError('qaira.xray.baseline_usage', 'Usage: qaira xray baseline set <runId>.');
    }
    const resolved = oneCapture(storage, opts.target, 'baseline set');
    if ('error' in resolved) return resolved.error;
    const pinned = baselines.pin(resolved.run.runId);
    if (pinned === null) {
      return userError('qaira.xray.run_not_found', `No captured run with id "${opts.target}".`);
    }
    if (opts.quiet !== true) {
      write(`✓ baseline pinned: ${pinned.testId} (${pinned.browser}) → run ${pinned.runId}`);
    }
    return {
      exitCode: ExitCode.SUCCESS,
      baseline: { action: 'set', run: pinned },
    };
  }

  if (sub === 'clear') {
    if (opts.target === undefined) {
      return userError(
        'qaira.xray.baseline_usage',
        'Usage: qaira xray baseline clear <runId|testId>.',
      );
    }
    // Accept a capture id or the printed run id (resolve its test+browser).
    const resolved = oneCapture(storage, opts.target, 'baseline clear');
    if ('error' in resolved) {
      return userError(
        resolved.error.error?.code ?? 'qaira.xray.run_not_found',
        resolved.error.error?.code === 'qaira.xray.ambiguous_run'
          ? (resolved.error.error.message ?? '')
          : `Pass a run id to clear its (test, browser) baseline.`,
      );
    }
    const run = resolved.run;
    baselines.clear(run.testId, run.browser);
    if (opts.quiet !== true) write(`✓ baseline cleared for ${run.testId} (${run.browser}).`);
    return {
      exitCode: ExitCode.SUCCESS,
      baseline: { action: 'clear', run },
    };
  }

  return userError('qaira.xray.baseline_usage', `Unknown baseline action "${sub}" (set|clear).`);
}

// ── volatility ────────────────────────────────────────────────────────

function volatilityVerb(storage: Storage, opts: XrayCommandOptions): XrayCommandResult {
  const volatility = new NetVolatilityRepository(storage.db);
  const sub = opts.sub ?? 'show';

  if (sub === 'reset') {
    const n = volatility.reset(opts.target);
    if (opts.quiet !== true) {
      write(
        `✓ cleared ${n} learned volatility entr${n === 1 ? 'y' : 'ies'}${opts.target ? ` for ${opts.target}` : ''}.`,
      );
    }
    return {
      exitCode: ExitCode.SUCCESS,
      volatility: {
        action: 'reset',
        ...(opts.target === undefined ? {} : { target: opts.target }),
        cleared: n,
      },
    };
  }

  if (sub === 'show') {
    if (opts.target === undefined) {
      return userError(
        'qaira.xray.volatility_usage',
        'Usage: qaira xray volatility show <testId> | reset [testId].',
      );
    }
    const rows = volatility.listByTest(opts.target);
    if (opts.json === true) {
      write(JSON.stringify(rows, null, 2));
      return {
        exitCode: ExitCode.SUCCESS,
        volatility: { action: 'show', target: opts.target, rows },
      };
    }
    if (opts.quiet !== true) {
      if (rows.length === 0) {
        // Distinguish "not enough green runs to learn from" from "≥2 green runs
        // exist but the responses were identical, so there's nothing volatile".
        const greenRuns = new NetRunsRepository(storage.db)
          .listByTest(opts.target)
          .filter((r) => r.isGreen).length;
        write(
          greenRuns >= 2
            ? `No volatility learned for "${opts.target}" — its ${greenRuns} green runs were identical (a stable contract, nothing to relax).`
            : `No learned volatility for "${opts.target}" yet — needs ≥2 green runs (have ${greenRuns}).`,
        );
      } else {
        write(`xray volatility — ${opts.target} (${rows.length} learned)`);
        for (const r of rows) {
          write(`  · [${r.kind}] ${r.identityKey.split('|').slice(0, 3).join(' ')}`);
        }
      }
      write('');
    }
    return {
      exitCode: ExitCode.SUCCESS,
      volatility: { action: 'show', target: opts.target, rows },
    };
  }

  return userError(
    'qaira.xray.volatility_usage',
    `Unknown volatility action "${sub}" (show|reset).`,
  );
}
