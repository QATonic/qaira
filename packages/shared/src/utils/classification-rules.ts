/**
 * Deterministic pre-classification signals for `classify.result` (defect 18).
 *
 * The same never-passing failure (a locator that matched nothing) was labelled
 * `locator_broken` in one workflow and `flaky` in another. These rules are
 * computed from the failure itself — its error text, its retry outcome and the
 * test's stored history — so they come out the same whichever command ran the
 * tests. The classifier prompt states them, and the runtime enforces them on
 * the model's answer: a contradiction is overridden or its confidence lowered,
 * and the runtime records why.
 *
 * Lives in @qaira/shared because the skill (prompt) and the runtime
 * (enforcement) both need it, and runtime must not depend on @qaira/skills.
 */
import type { ResultClassification } from '../schemas/skill-io.js';

export type ClassificationCategory = ResultClassification['category'];
export type ClassificationAction = ResultClassification['suggestedAction'];

/** What the rules read from a failed test. Mirrors ClassifyResultInput. */
export type ClassificationEvidence = {
  /** Final status after retries; `flaky` means a retry passed. */
  status: string;
  error?: { message: string; stack?: string | undefined } | undefined;
  historicalRuns: ReadonlyArray<{ status: string }>;
  networkDiff?: { hasFailSignal: boolean } | undefined;
};

export type ClassificationSignals = {
  /** Passes on record for this test: a retry that passed, or passing history runs. */
  passesOnRecord: number;
  /** The locator never matched an element (0 elements, `element(s) not found`). */
  locatorNotFound: boolean;
  /**
   * The missing element was the subject of an `expect(locator)` assertion, not
   * of an action. That is ambiguous: a wrong locator, or the app not showing
   * the element — a missing error message can be the bug (live test: real bugs
   * were labelled locator_broken and never filed).
   */
  assertedElementMissing: boolean;
  /** An assertion found its target and got a different value. */
  assertionMismatch: boolean;
  /** xray saw a backend fail signal on a call this test made. */
  networkFailSignal: boolean;
  /** xray captured this test's traffic (a network diff exists). */
  networkCaptured: boolean;
};

export type ClassificationRuleId =
  | 'flaky_requires_variance'
  | 'locator_not_found'
  | 'assertion_value_mismatch'
  | 'divergence_requires_capture';

export type AppliedClassificationRule = {
  rule: ClassificationRuleId;
  effect: 'overridden' | 'confidence_lowered';
  from: ClassificationCategory;
  to: ClassificationCategory;
  fromConfidence: number;
  toConfidence: number;
  reason: string;
};

/** Default action per category; mirrors the classify.result rubric. */
export const CLASSIFICATION_ACTION: Record<ClassificationCategory, ClassificationAction> = {
  real_failure: 'create_defect',
  flaky: 'retry',
  environmental: 'investigate_env',
  locator_broken: 'heal_locator',
  expectation_outdated: 'update_test',
  backend_divergence: 'create_defect',
  unknown: 'needs_human_review',
};

/** Confidence given to a category the rules chose themselves. */
const OVERRIDE_CONFIDENCE = 0.8;
/** Confidence given to `unknown` when the rules reject the model's answer without a better one. */
const UNKNOWN_CONFIDENCE = 0.3;
/** Ceiling for a model answer that contradicts a strong signal. */
const CONTRADICTION_CEILING = 0.5;

/** Strip ANSI colour codes Playwright leaves in error text. */
function plain(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u001b\[[0-9;]*m/g, '');
}

/** `Received: <element(s) not found>`, `Error: element(s) not found`, "resolved to 0 elements". */
const NOT_FOUND = /element\(s\) not found|resolved to 0 elements/i;
/** The call log shows the locator did match something ("locator resolved to <button …>"). */
const RESOLVED_SOMETHING =
  /locator resolved to (?:<|[1-9]\d* element)|resolved to [1-9]\d* elements?/i;
/** A locator action/assertion that timed out while waiting for its element. */
const WAITED_FOR_LOCATOR =
  /Timeout \d+ms exceeded[\s\S]*waiting for (?:locator|getBy[A-Za-z]+|frameLocator)\(/i;
/** A `Received …:` line that carries a real value (not the not-found placeholder). */
const RECEIVED_VALUE = /^\s*Received(?: [a-z ]+)?:\s*(?!<element\(s\) not found>)\S/im;
const EXPECTED_LINE = /^\s*Expected(?: [a-z ]+)?:/im;
/** Call-log line Playwright writes when a found element had the wrong value. */
const UNEXPECTED_VALUE = /unexpected value /i;
/** A failed `expect(locator)…` assertion (as opposed to an action like click/fill). */
const ASSERTION_FAILURE = /expect\(locator\)\.\w+/;

/**
 * Compute the deterministic signals for one failed test.
 *
 * @param evidence The failed test's status, error and history.
 * @returns Signals the classifier must respect.
 */
export function deriveClassificationSignals(
  evidence: ClassificationEvidence,
): ClassificationSignals {
  const text = plain(`${evidence.error?.message ?? ''}\n${evidence.error?.stack ?? ''}`);
  const historyPasses = evidence.historicalRuns.filter(
    (r) => r.status === 'passed' || r.status === 'flaky',
  ).length;
  const retryPass = evidence.status === 'flaky' ? 1 : 0;
  const resolvedSomething = RESOLVED_SOMETHING.test(text);
  const locatorNotFound =
    NOT_FOUND.test(text) || (WAITED_FOR_LOCATOR.test(text) && !resolvedSomething);
  const assertionMismatch =
    !locatorNotFound &&
    (UNEXPECTED_VALUE.test(text) || (EXPECTED_LINE.test(text) && RECEIVED_VALUE.test(text)));
  return {
    passesOnRecord: historyPasses + retryPass,
    locatorNotFound,
    assertedElementMissing: locatorNotFound && ASSERTION_FAILURE.test(text),
    assertionMismatch,
    networkFailSignal: evidence.networkDiff?.hasFailSignal === true,
    networkCaptured: evidence.networkDiff !== undefined,
  };
}

/**
 * Render the signals as prompt lines for the classifier. The wording states
 * each rule the runtime will enforce, so the model can follow it.
 */
export function describeClassificationSignals(signals: ClassificationSignals): string[] {
  const lines = [
    signals.passesOnRecord > 0
      ? `- Variance: this test has passed ${signals.passesOnRecord} time(s) in retries or history.`
      : '- Variance: NONE. The test has never passed in retries or stored history, so it must not be classified as flaky. Its expectation has not been confirmed by a pass, so decide from the error and the oracle whether the app or the test is wrong.',
  ];
  if (signals.assertedElementMissing) {
    lines.push(
      '- Missing element: the element the assertion checks was never found. Either the locator is wrong or the app did not show it — a missing message or element can itself be the bug. Choose locator_broken only if the page shows that element under a different selector; otherwise real_failure (or expectation_outdated).',
    );
  } else if (signals.locatorNotFound) {
    lines.push(
      '- Locator: the target element was never found (0 elements) on every attempt. Strong signal for locator_broken.',
    );
  }
  if (signals.assertionMismatch) {
    lines.push(
      '- Assertion: the target was found but its value differed from the expected value. Strong signal for real_failure (or expectation_outdated if the change looks intentional).',
    );
  }
  if (signals.networkFailSignal) {
    lines.push('- Network: xray recorded a backend fail signal for this test.');
  }
  return lines;
}

/** Categories a strong signal tolerates without comment. */
const LOCATOR_COMPATIBLE: ReadonlySet<ClassificationCategory> = new Set(['locator_broken']);
const MISMATCH_COMPATIBLE: ReadonlySet<ClassificationCategory> = new Set([
  'real_failure',
  'expectation_outdated',
]);

/**
 * Apply the hard rules to the model's classification.
 *
 * - `flaky` without a pass on record is overridden: to the strong-signal
 *   category if there is one, else to `unknown`.
 * - A strong signal overrides `unknown`, and `locator_broken` when the
 *   element was in fact found. Any other contradicting category keeps its
 *   label but its confidence is capped, so a reviewer sees it as uncertain.
 * - `backend_divergence` backed by an xray fail signal is never contradicted.
 *
 * @param classification The model's classification.
 * @param signals Signals from {@link deriveClassificationSignals}.
 * @returns The classification to store and the rules that changed it.
 */
export function enforceClassificationRules(
  classification: ResultClassification,
  signals: ClassificationSignals,
): { classification: ResultClassification; applied: AppliedClassificationRule[] } {
  const applied: AppliedClassificationRule[] = [];
  let current = classification;
  // A missing assertion subject is ambiguous, so only an action that never
  // found its element is a strong locator signal.
  const locatorSignal = signals.locatorNotFound && !signals.assertedElementMissing;
  const strong: ClassificationCategory | null = locatorSignal
    ? 'locator_broken'
    : signals.assertionMismatch
      ? 'real_failure'
      : null;
  const strongRule: ClassificationRuleId = locatorSignal
    ? 'locator_not_found'
    : 'assertion_value_mismatch';
  const strongReason = locatorSignal
    ? 'the locator matched 0 elements on every attempt'
    : 'the assertion found its target and got a different value';

  const override = (
    rule: ClassificationRuleId,
    to: ClassificationCategory,
    reason: string,
  ): void => {
    const toConfidence = to === 'unknown' ? UNKNOWN_CONFIDENCE : OVERRIDE_CONFIDENCE;
    applied.push({
      rule,
      effect: 'overridden',
      from: current.category,
      to,
      fromConfidence: current.confidence,
      toConfidence,
      reason,
    });
    current = {
      ...current,
      category: to,
      confidence: toConfidence,
      suggestedAction: CLASSIFICATION_ACTION[to],
      reasoning: `Qaira rule ${rule} changed "${current.category}" to "${to}": ${reason}. Model reasoning: ${current.reasoning}`,
      signals: [...current.signals, `rule:${rule}`],
    };
  };

  // backend_divergence needs captured traffic to diverge from (live test: it
  // was returned for runs without --xray).
  if (current.category === 'backend_divergence' && !signals.networkCaptured) {
    override(
      'divergence_requires_capture',
      strong ?? 'unknown',
      'backend_divergence needs xray network capture and none was recorded for this test',
    );
    return { classification: current, applied };
  }

  if (current.category === 'flaky' && signals.passesOnRecord === 0) {
    override(
      'flaky_requires_variance',
      strong ?? 'unknown',
      `flaky needs a pass in retries or history and this test has none${strong !== null ? `; ${strongReason}` : ''}`,
    );
    return { classification: current, applied };
  }

  if (strong === null) return { classification: current, applied };
  const compatible = locatorSignal ? LOCATOR_COMPATIBLE : MISMATCH_COMPATIBLE;
  if (compatible.has(current.category) || current.category === 'flaky') {
    return { classification: current, applied };
  }
  if (current.category === 'backend_divergence' && signals.networkFailSignal) {
    return { classification: current, applied };
  }
  if (
    current.category === 'unknown' ||
    (signals.assertionMismatch && current.category === 'locator_broken')
  ) {
    override(strongRule, strong, strongReason);
    return { classification: current, applied };
  }
  if (current.confidence > CONTRADICTION_CEILING) {
    applied.push({
      rule: strongRule,
      effect: 'confidence_lowered',
      from: current.category,
      to: current.category,
      fromConfidence: current.confidence,
      toConfidence: CONTRADICTION_CEILING,
      reason: `"${current.category}" contradicts a strong ${strong} signal: ${strongReason}`,
    });
    current = {
      ...current,
      confidence: CONTRADICTION_CEILING,
      signals: [...current.signals, `rule:${strongRule}`],
    };
  }
  return { classification: current, applied };
}
