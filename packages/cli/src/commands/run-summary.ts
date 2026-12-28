/**
 * What `qaira run` decided about its failures: classifications, the heal
 * attempt, and filed defects (defect 14). Built from the workflow's database
 * rows and audit log after the run, so it reflects what actually happened
 * rather than what the event stream happened to carry.
 */
import type { Storage } from '@qaira/runtime';

export type RunSummary = {
  classifications: Array<{
    testName: string;
    testFile: string;
    category: string;
    confidence: number;
    suggestedAction: string;
    reasoning: string;
  }>;
  heal: {
    status:
      | 'proposed'
      | 'verified'
      | 'verification_failed'
      | 'applied'
      | 'no_fix'
      | 'skipped'
      | 'rejected';
    testName?: string;
    testFile?: string;
    /** Spec path relative to the project, for the `qaira fix` hint. */
    specPath?: string;
    oldLocator?: string;
    newLocator?: string;
    /** heal.locator's fixKind; only locator swaps can be applied by `qaira fix`. */
    fixKind?: string;
    confidence?: number;
    mode?: string;
    rolledBack?: boolean;
    reason?: string;
  } | null;
  /** Why Playwright ran no tests (an errored run), e.g. "No tests found". */
  runError?: string;
  /** Classification stopped early: cost cap reached or provider unavailable (V6-05, V6-06). */
  aiStopped?: { reason: string; unclassified: string[] };
  defects: Array<{
    testName?: string;
    title?: string;
    target?: string;
    success: boolean;
    /** An earlier run filed this same failure; it was not filed again. */
    alreadyFiled?: boolean;
    url?: string;
    id?: string;
    error?: string;
  }>;
};

type Db = Storage['db'];

const CATEGORY_LABELS: Record<string, string> = {
  real_failure: 'real failure',
  locator_broken: 'broken locator',
  flaky: 'flaky',
  environmental: 'environment problem',
  expectation_outdated: 'outdated expectation',
  backend_divergence: 'backend divergence',
  unknown: 'unknown',
};

/** Heal decisions, most decisive last-wins, mapped to a summary status. */
const HEAL_STATUS: Record<string, NonNullable<RunSummary['heal']>['status']> = {
  'heal.heal_proposed': 'proposed',
  'heal.heal_reverify': 'applied',
  'heal.heal_verified': 'verified',
  'heal.heal_verification_failed': 'verification_failed',
  'heal.heal_rolled_back': 'verification_failed',
  'heal.heal_no_fix': 'no_fix',
  'heal.heal_skipped': 'skipped',
  'heal.heal_apply_rejected': 'rejected',
  'heal.heal_apply_error': 'rejected',
};

/** Fix kinds `qaira fix` can apply as a locator substitution. */
const LOCATOR_SWAPS = new Set(['selector_updated', 'alternative_strategy']);

/** A skip that only means "nothing needed healing" isn't worth reporting. */
const QUIET_SKIP = 'no heal_locator-classified failure found';

const DEFECT_KINDS = new Set([
  'defect_triage.defect_filed',
  'defect_triage.defect_recovered',
  'defect_triage.defect_file_failed',
  'defect_triage.defect_reconciliation_required',
  'defect_triage.defect_already_filed',
  // Not filed to GitHub/Jira: it did not fail again on a re-run (v0.6).
  'defect_triage.defect_not_reproduced',
]);

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/**
 * Collect the run's AI results from storage.
 *
 * @param db Workflow database.
 * @param workflowId The `qaira run` workflow.
 */
export function buildRunSummary(db: Db, workflowId: string): RunSummary {
  // Latest classification per test across the workflow's runs (a heal re-run
  // re-classifies), in first-seen order.
  const rows = db
    .prepare(
      `SELECT tr.test_name AS testName, tr.test_file AS testFile, tr.classification_json AS c
         FROM test_results tr JOIN runs r ON r.id = tr.run_id
        WHERE r.workflow_id = ? AND tr.classification_json IS NOT NULL
        ORDER BY r.started_at, tr.rowid`,
    )
    .all(workflowId) as Array<{ testName: string; testFile: string; c: string }>;
  const byTest = new Map<string, RunSummary['classifications'][number]>();
  for (const row of rows) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(row.c) as Record<string, unknown>;
    } catch {
      continue;
    }
    const c = (parsed['classification'] ?? parsed) as Record<string, unknown>;
    if (typeof c['category'] !== 'string') continue;
    byTest.set(row.testName, {
      testName: row.testName,
      testFile: row.testFile,
      category: c['category'],
      confidence: typeof c['confidence'] === 'number' ? c['confidence'] : 0,
      suggestedAction: str(c['suggestedAction']) ?? 'unknown',
      reasoning: str(c['reasoning']) ?? '',
    });
  }

  const entries = (
    db
      .prepare(
        `SELECT skill_id AS skillId, event, payload_json AS p FROM audit_log
          WHERE workflow_id = ? AND skill_id IN ('heal.locator', 'defect.create') ORDER BY id`,
      )
      .all(workflowId) as Array<{ skillId: string; event: string; p: string }>
  ).map((e) => ({ ...e, payload: JSON.parse(e.p) as Record<string, unknown> }));

  // Cast, not annotation: keeps TS from narrowing to null across the loop below.
  let heal = null as RunSummary['heal'];
  let fix: Record<string, unknown> | undefined;
  for (const e of entries) {
    if (e.skillId !== 'heal.locator') continue;
    const kind = str(e.payload['kind']);
    if (kind === 'skill_output') {
      fix = (e.payload['output'] as { fix?: Record<string, unknown> } | undefined)?.fix;
      continue;
    }
    const status = kind !== undefined ? HEAL_STATUS[kind] : undefined;
    if (status === undefined) continue;
    if (status === 'skipped' && e.payload['reason'] === QUIET_SKIP) continue;
    const p = e.payload;
    // Later decisions (e.g. heal_verified) may omit fields an earlier one recorded.
    const testName: string | undefined =
      str(p['testName']) ?? str(p['healedTest']) ?? heal?.testName;
    const testFile: string | undefined = str(p['testFile']) ?? heal?.testFile;
    const specPath: string | undefined = str(p['specPath']) ?? heal?.specPath;
    const mode: string | undefined = str(p['mode']) ?? heal?.mode;
    // The readable detail over the bare code ("no_fix_kind" told nothing, live test).
    const reason = str(p['reason']) ?? str(p['detail']) ?? str(p['rejectReason']);
    heal = {
      status,
      ...(testName !== undefined ? { testName } : {}),
      ...(testFile !== undefined ? { testFile } : {}),
      ...(specPath !== undefined ? { specPath } : {}),
      ...(typeof p['confidence'] === 'number' ? { confidence: p['confidence'] } : {}),
      ...(mode !== undefined ? { mode } : {}),
      ...(kind === 'heal.heal_rolled_back' ? { rolledBack: true } : {}),
      ...(reason !== undefined ? { reason } : {}),
    };
  }
  if (heal !== null && fix !== undefined) {
    const oldLocator = str(fix['oldLocator']);
    const newLocator = str(fix['newLocator']);
    const fixKind = str(fix['fixKind']);
    if (oldLocator !== undefined) heal.oldLocator = oldLocator;
    if (newLocator !== undefined) heal.newLocator = newLocator;
    if (fixKind !== undefined) heal.fixKind = fixKind;
  }

  const defects: RunSummary['defects'] = [];
  for (const e of entries) {
    const kind = str(e.payload['kind']);
    if (e.skillId !== 'defect.create' || kind === undefined || !DEFECT_KINDS.has(kind)) continue;
    const p = e.payload;
    const fields = ['testName', 'title', 'target', 'url', 'id', 'error'] as const;
    const alreadyFiled = kind === 'defect_triage.defect_already_filed';
    const d: RunSummary['defects'][number] = {
      success:
        alreadyFiled ||
        kind === 'defect_triage.defect_filed' ||
        kind === 'defect_triage.defect_recovered',
      ...(alreadyFiled ? { alreadyFiled: true } : {}),
    };
    for (const f of fields) {
      const v = str(p[f]);
      if (v !== undefined) d[f] = v;
    }
    defects.push(d);
  }

  // The latest run's error, when Playwright ran nothing (live test: a pattern
  // matching no test ended with exit 3 and no reason).
  const lastRun = db
    .prepare(
      `SELECT payload_json AS p FROM audit_log
        WHERE workflow_id = ? AND event = 'execution.completed' ORDER BY id DESC LIMIT 1`,
    )
    .get(workflowId) as { p: string } | undefined;
  const runError =
    lastRun !== undefined
      ? str((JSON.parse(lastRun.p) as Record<string, unknown>)['errorReason'])
      : undefined;
  const stoppedRow = db
    .prepare(
      `SELECT payload_json AS p FROM audit_log
        WHERE workflow_id = ? AND skill_id = 'classify.result'
          AND json_extract(payload_json, '$.kind') = 'classification.stopped'
        ORDER BY id DESC LIMIT 1`,
    )
    .get(workflowId) as { p: string } | undefined;
  let aiStopped: RunSummary['aiStopped'];
  if (stoppedRow !== undefined) {
    const p = JSON.parse(stoppedRow.p) as { reason?: unknown; unclassified?: unknown };
    aiStopped = {
      reason: str(p.reason) ?? 'AI unavailable',
      unclassified: Array.isArray(p.unclassified)
        ? p.unclassified.filter((t): t is string => typeof t === 'string')
        : [],
    };
  }
  return {
    classifications: [...byTest.values()],
    heal,
    defects,
    ...(runError !== undefined ? { runError } : {}),
    ...(aiStopped !== undefined ? { aiStopped } : {}),
  };
}

/** First sentence (or line) of a model explanation, capped for the terminal. */
function oneLine(text: string): string {
  const first = text.trim().split(/\r?\n|(?<=[.!?])\s+/u)[0] ?? '';
  return first.length > 160 ? `${first.slice(0, 157)}…` : first;
}

function testTitle(testName: string): string {
  const parts = testName.split(' > ');
  return parts[parts.length - 1] ?? testName;
}

/**
 * Render the summary for the terminal. Empty string when there is nothing to
 * report (e.g. every test passed).
 *
 * @param summary From `buildRunSummary`.
 * @param opts.noDefect Whether defect filing was turned off for this run.
 */
export function renderRunSummary(summary: RunSummary, opts: { noDefect: boolean }): string {
  const blocks: string[] = [];

  if (summary.classifications.length > 0) {
    const lines = ['Classification'];
    for (const c of summary.classifications) {
      const label = CATEGORY_LABELS[c.category] ?? c.category.replace(/_/gu, ' ');
      const reason = oneLine(c.reasoning);
      lines.push(`  ✗ ${c.testName}`);
      lines.push(`      ${label} (${c.confidence.toFixed(2)})${reason ? ` — ${reason}` : ''}`);
    }
    blocks.push(lines.join('\n'));
  }

  if (summary.aiStopped !== undefined) {
    const s = summary.aiStopped;
    const lines = [
      `⚠ Classification stopped (${s.reason}).`,
      `  ${s.unclassified.length} failure(s) not classified; no heal or defect was attempted. The test results above stand.`,
      ...s.unclassified.map((t) => `  ○ ${t}`),
    ];
    blocks.push(lines.join('\n'));
  }

  const h = summary.heal;
  if (h !== null) {
    const lines: string[] = [];
    // No diff when nothing would change (an identical −/+ pair, live test).
    const diff =
      h.oldLocator !== undefined && h.newLocator !== undefined && h.oldLocator !== h.newLocator
        ? [`  - ${h.oldLocator}`, `  + ${h.newLocator}`]
        : [];
    const name = h.testName !== undefined ? [`  ${h.testName}`] : [];
    switch (h.status) {
      case 'proposed': {
        // `qaira fix --auto` applies only locator swaps; anything else (a
        // wait, a restructure) would be refused, so don't offer it (O7).
        if (h.fixKind !== undefined && !LOCATOR_SWAPS.has(h.fixKind)) {
          lines.push(
            `Suggested change (edit the test by hand — ${h.fixKind.replace(/_/gu, ' ')})`,
            ...name,
            ...diff,
          );
          break;
        }
        lines.push(`Proposed heal (not applied — ${h.mode ?? 'LITE'} mode)`, ...name, ...diff);
        const spec = h.specPath ?? h.testFile;
        if (spec !== undefined) {
          const scenario =
            h.testName !== undefined
              ? ` --scenario "${testTitle(h.testName).replace(/"/gu, '\\"')}"`
              : '';
          lines.push(`  Apply with: qaira fix ${spec}${scenario} --auto`);
        }
        break;
      }
      case 'verified':
        lines.push('Heal applied and verified', ...name, ...diff);
        break;
      case 'applied':
        lines.push('Heal applied (not re-verified)', ...name, ...diff);
        break;
      case 'verification_failed':
        lines.push(
          `Heal applied but the healed test still failed (${h.rolledBack === true ? 'rolled back' : 'patch kept'})`,
          ...name,
          ...diff,
        );
        break;
      case 'no_fix':
        lines.push('Heal: no fix found', ...name);
        break;
      case 'skipped':
        lines.push(`Heal skipped: ${h.reason ?? 'not attempted'}`);
        break;
      case 'rejected':
        lines.push(`Heal rejected: ${h.reason ?? 'the patch failed validation'}`, ...name, ...diff);
        break;
    }
    blocks.push(lines.join('\n'));
  }

  const wantsDefect = summary.classifications.some((c) => c.suggestedAction === 'create_defect');
  if (summary.defects.length > 0) {
    const lines = ['Defects'];
    for (const d of summary.defects) {
      const target = d.target ?? 'stdout';
      const title = d.title ?? d.testName ?? '(untitled)';
      lines.push(
        d.alreadyFiled === true
          ? `  ↺ already filed (${target}): ${title}${d.url !== undefined ? ` → ${d.url}` : ''}`
          : d.success
            ? `  ✓ filed (${target}): ${title}${d.url !== undefined ? ` → ${d.url}` : ''}`
            : `  ✗ not filed (${target}): ${title}${d.error !== undefined ? ` — ${d.error}` : ''}`,
      );
    }
    blocks.push(lines.join('\n'));
  } else if (wantsDefect && opts.noDefect) {
    blocks.push('Defects\n  not filed (--no-defect)');
  }

  return blocks.length === 0 ? '' : `${blocks.join('\n\n')}\n`;
}
