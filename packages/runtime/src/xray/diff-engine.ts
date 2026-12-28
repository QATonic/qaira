import type { NetVolatilityRow } from '@qaira/shared';
import type { GraphEntry, RunGraph } from './baseline.js';

// DiffEngine — compare a candidate run's causal graph against a baseline's and
// emit ordered, volatility-aware divergences (spec §8). Deterministic, no LLM.
//
// Severity order (high → low): ERROR_RESPONSE, STATUS_CHANGED, MISSING_CALL,
// NEW_CALL, SCHEMA_CHANGED, VALUE_CHANGED. Learned volatility suppresses noise:
// presence-unstable identities don't raise NEW/MISSING; value-volatile fields
// don't raise VALUE_CHANGED (shape still matters).

export type DiffClass =
  | 'ERROR_RESPONSE'
  | 'STATUS_CHANGED'
  | 'MISSING_CALL'
  | 'NEW_CALL'
  | 'SCHEMA_CHANGED'
  | 'VALUE_CHANGED';

/** A fail-signal class routes to the classifier / can flip `--xray-strict`. */
export const FAIL_SIGNAL_CLASSES: ReadonlySet<DiffClass> = new Set([
  'ERROR_RESPONSE',
  'STATUS_CHANGED',
]);

const SEVERITY: Record<DiffClass, number> = {
  ERROR_RESPONSE: 6,
  STATUS_CHANGED: 5,
  MISSING_CALL: 4,
  NEW_CALL: 3,
  SCHEMA_CHANGED: 2,
  VALUE_CHANGED: 1,
};

export interface Divergence {
  diffClass: DiffClass;
  identityKey: string;
  stepId: string | null;
  attribution: string;
  /** Human-readable one-liner (also the basis of the classifier summary). */
  detail: string;
  /** True for ERROR_RESPONSE / STATUS_CHANGED — feeds the classifier. */
  failSignal: boolean;
}

export interface DiffResult {
  divergences: Divergence[];
  /** True if any fail-signal divergence is present. */
  hasFailSignal: boolean;
}

export interface DiffOptions {
  /** Learned volatility for this test (suppresses value/presence noise). */
  volatility?: readonly NetVolatilityRow[];
  /** Treat the candidate run's test as having passed its UI assertions. */
  uiPassed?: boolean;
  /**
   * Let `background`-attributed traffic raise fail-signals too. Default false:
   * pollers/analytics/heartbeats are captured but excluded from fail-signals
   * (§4.2), so a failed analytics beacon never flips `--xray-strict`.
   */
  backgroundIsFailSignal?: boolean;
}

function statusClass(status: number | null): string {
  // null / 0 / negative = the response never completed (page teardown, aborted,
  // streaming). That's "unknown", NOT an error class — treating it as a class
  // would make every incomplete teardown request a STATUS_CHANGED. (§10)
  if (status === null || status <= 0) return 'unknown';
  if (status >= 500) return '5xx';
  if (status >= 400) return '4xx';
  if (status >= 300) return '3xx';
  if (status >= 200) return '2xx';
  return 'other';
}

/** A genuine HTTP error (4xx/5xx). Incomplete/unknown (null/≤0) is NOT an error. */
function isErrorStatus(status: number | null): boolean {
  return status !== null && status >= 400;
}

/** Incomplete capture: no real response was observed (teardown/abort/stream). */
function isUnknownStatus(status: number | null, errorText: string | null): boolean {
  return errorText === null && (status === null || status <= 0);
}

/**
 * Diff a candidate run graph against a baseline graph.
 *
 * @param run      the candidate run's causal graph
 * @param baseline the baseline run's causal graph
 */
export function diffGraphs(run: RunGraph, baseline: RunGraph, opts: DiffOptions = {}): DiffResult {
  const presenceUnstable = new Set(
    (opts.volatility ?? []).filter((v) => v.kind === 'presence').map((v) => v.identityKey),
  );
  const valueVolatile = new Set(
    (opts.volatility ?? []).filter((v) => v.kind === 'value').map((v) => v.identityKey),
  );

  // Background traffic (pollers/analytics/heartbeats) is captured but excluded
  // from fail-signals by default (§4.2). It can still surface as info, but a
  // failed analytics beacon must never flip --xray-strict or reach the classifier.
  const backgroundFailSignal = opts.backgroundIsFailSignal === true;

  const divergences: Divergence[] = [];
  const emit = (
    diffClass: DiffClass,
    e: Pick<GraphEntry, 'identityKey' | 'stepId' | 'attribution'>,
    detail: string,
  ): void => {
    const isFail =
      FAIL_SIGNAL_CLASSES.has(diffClass) &&
      (backgroundFailSignal || e.attribution !== 'background');
    divergences.push({
      diffClass,
      identityKey: e.identityKey,
      stepId: e.stepId,
      attribution: e.attribution,
      detail,
      failSignal: isFail,
    });
  };

  // Walk the candidate run: ERROR_RESPONSE, STATUS_CHANGED, SCHEMA/VALUE, NEW.
  for (const [key, entry] of run) {
    const base = baseline.get(key);

    // Incomplete capture (null/≤0 status, no error text) = teardown/abort/stream.
    // Never a divergence on its own (§10) — skip entirely.
    if (isUnknownStatus(entry.status, entry.errorText)) continue;

    // ERROR_RESPONSE: a real 4xx/5xx or a `requestfailed` (errorText present).
    // Strongest when the UI passed (the whole point — UI green, backend broke).
    if (isErrorStatus(entry.status) || entry.errorText !== null) {
      // The baseline had the same error (a missing favicon, a known 404): not
      // a divergence, so it never fails `--xray-strict` (live test H7).
      if (
        base !== undefined &&
        base.status === entry.status &&
        base.errorText === entry.errorText
      ) {
        continue;
      }
      const ui = opts.uiPassed === true ? ' (UI assertions passed)' : '';
      emit(
        'ERROR_RESPONSE',
        entry,
        `${describe(entry)} returned ${entry.errorText ?? entry.status ?? 'error'}${ui}`,
      );
      // An errored call can't meaningfully also be STATUS_CHANGED/SCHEMA — skip.
      continue;
    }

    if (base !== undefined) {
      // STATUS_CHANGED: same identity, different status class (2xx→4xx, etc.).
      // Skip if either side is 'unknown' (incomplete) — not a real class change.
      const runClass = statusClass(entry.status);
      const baseClass = statusClass(base.status);
      if (runClass !== 'unknown' && baseClass !== 'unknown' && runClass !== baseClass) {
        emit(
          'STATUS_CHANGED',
          entry,
          `${describe(entry)} status ${base.status ?? '—'} → ${entry.status ?? '—'}`,
        );
      } else if (
        entry.shapeHash !== null &&
        base.shapeHash !== null &&
        entry.shapeHash !== base.shapeHash
      ) {
        // SCHEMA_CHANGED: response shape differs (a dropped/renamed/retyped field).
        emit('SCHEMA_CHANGED', entry, `${describe(entry)} response shape changed`);
      } else if (
        entry.respHash !== null &&
        base.respHash !== null &&
        entry.respHash !== base.respHash &&
        !valueVolatile.has(key)
      ) {
        // VALUE_CHANGED: canonical value differs, shape identical, and the
        // identity isn't value-volatile. Info-only.
        emit('VALUE_CHANGED', entry, `${describe(entry)} response value changed`);
      }
    } else if (!presenceUnstable.has(key)) {
      // NEW_CALL: identity present in the run, absent from baseline, and the
      // identity has stable presence (else it's a known poller — suppressed).
      emit('NEW_CALL', entry, `${describe(entry)} is new vs baseline`);
    }
  }

  // MISSING_CALL: identity in baseline absent from the run (stable presence only).
  for (const [key, base] of baseline) {
    if (!run.has(key) && !presenceUnstable.has(key)) {
      emit('MISSING_CALL', base, `${describe(base)} was expected but did not occur`);
    }
  }

  // Order by severity desc, then identity for determinism.
  divergences.sort(
    (a, b) =>
      SEVERITY[b.diffClass] - SEVERITY[a.diffClass] || a.identityKey.localeCompare(b.identityKey),
  );

  return {
    divergences,
    hasFailSignal: divergences.some((d) => d.failSignal),
  };
}

function describe(e: Pick<GraphEntry, 'identityKey' | 'method'>): string {
  // identityKey is METHOD|host|template[|gql]; render host+path for readability.
  const parts = e.identityKey.split('|');
  return parts.length >= 3 ? `${parts[0]} ${parts[1]}${parts[2]}` : e.identityKey;
}

/**
 * Build the compact (≤~1,500 token) summary the failure classifier receives.
 * Deterministic: severest-first, truncated to `maxLines`. The classifier never
 * sees raw bodies — only identity keys, classes, and details.
 */
export function summarizeForClassifier(result: DiffResult, maxLines = 20): string {
  if (result.divergences.length === 0) return 'No backend network divergences detected.';
  const lines = result.divergences
    .slice(0, maxLines)
    .map((d) => `- [${d.diffClass}] ${d.detail} {attribution: ${d.attribution}}`);
  const omitted = result.divergences.length - lines.length;
  if (omitted > 0) lines.push(`- …and ${omitted} more (lower severity).`);
  return lines.join('\n');
}
