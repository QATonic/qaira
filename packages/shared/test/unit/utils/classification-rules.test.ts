import { describe, expect, it } from 'vitest';
import {
  deriveClassificationSignals,
  describeClassificationSignals,
  enforceClassificationRules,
  type ClassificationEvidence,
} from '../../../src/utils/classification-rules.js';
import type { ResultClassification } from '../../../src/schemas/skill-io.js';

// Error text captured from real Playwright runs (1.56).
const CLICK_NOT_FOUND =
  "TimeoutError: locator.click: Timeout 1500ms exceeded.\nCall log:\n  - waiting for locator('#login-button')\n";
const FILL_NOT_FOUND =
  "TimeoutError: locator.fill: Timeout 1500ms exceeded.\nCall log:\n  - waiting for getByLabel('Email')\n";
const VISIBLE_NOT_FOUND =
  "Error: expect(locator).toBeVisible() failed\n\nLocator: locator('#nope')\nExpected: visible\nTimeout: 1500ms\nError: element(s) not found\n\nCall log:\n  - Expect \"toBeVisible\" with timeout 1500ms\n  - waiting for locator('#nope')\n";
const TEXT_NOT_FOUND =
  'Error: expect(locator).toHaveText(expected) failed\n\nLocator: getByTestId(\'nope\')\nExpected: "x"\nTimeout: 1500ms\nError: element(s) not found\n\nCall log:\n  - Expect "toHaveText" with timeout 1500ms\n  - waiting for getByTestId(\'nope\')\n';
// Older Playwright puts the placeholder on the Received line.
const TEXT_NOT_FOUND_OLD =
  'Error: expect(locator).toHaveText(expected) failed\n\nLocator: getByTestId(\'nope\')\nExpected string: "x"\nReceived: <element(s) not found>\nTimeout: 1500ms\n';
const TEXT_MISMATCH =
  'Error: expect(locator).toHaveText(expected) failed\n\nLocator:  getByTestId(\'greeting\')\nExpected: "Hello, Demo User"\nReceived: "Hello, demo"\nTimeout:  1500ms\n\nCall log:\n  - Expect "toHaveText" with timeout 1500ms\n  - waiting for getByTestId(\'greeting\')\n    5 × locator resolved to <p data-testid="greeting">Hello, demo</p>\n      - unexpected value "Hello, demo"\n';
const URL_MISMATCH =
  'Error: expect(page).toHaveURL(expected) failed\n\nExpected pattern: /dashboard/\nReceived string:  "about:blank"\nTimeout: 1500ms\n\nCall log:\n  - Expect "toHaveURL" with timeout 1500ms\n    5 × unexpected value "about:blank"\n';
const STRICT_MODE =
  "Error: locator.click: Error: strict mode violation: getByRole('button', { name: 'Go' }) resolved to 2 elements:\n    1) <button id=\"b\">Go</button> aka locator('[id=\"b\"]')\n    2) <button>Go</button> aka getByRole('button', { name: 'Go' }).nth(1)\n\nCall log:\n  - waiting for getByRole('button', { name: 'Go' })\n";
const CLICK_FOUND_BUT_TIMEOUT =
  'TimeoutError: locator.click: Timeout 3000ms exceeded.\nCall log:\n  - waiting for locator(\'#b\')\n  - locator resolved to <button id="b" disabled>Go</button>\n  - element is not enabled\n';
const NAV_REFUSED = 'Error: page.goto: net::ERR_CONNECTION_REFUSED at http://localhost:3000/';

function evidence(
  message: string,
  over: Partial<ClassificationEvidence> = {},
): ClassificationEvidence {
  return { status: 'failed', error: { message }, historicalRuns: [], ...over };
}

function model(
  category: ResultClassification['category'],
  confidence = 0.82,
): ResultClassification {
  return {
    category,
    confidence,
    reasoning: 'model says so',
    suggestedAction: 'retry',
    signals: ['timeout'],
  };
}

describe('deriveClassificationSignals', () => {
  it('reads a click that never found its element as locator-not-found', () => {
    const s = deriveClassificationSignals(evidence(CLICK_NOT_FOUND));
    expect(s.locatorNotFound).toBe(true);
    expect(s.assertionMismatch).toBe(false);
  });

  it('reads a fill that never found its element as locator-not-found', () => {
    expect(deriveClassificationSignals(evidence(FILL_NOT_FOUND)).locatorNotFound).toBe(true);
  });

  it('reads expect(...) "element(s) not found" as locator-not-found', () => {
    expect(deriveClassificationSignals(evidence(VISIBLE_NOT_FOUND)).locatorNotFound).toBe(true);
    for (const message of [TEXT_NOT_FOUND, TEXT_NOT_FOUND_OLD]) {
      const t = deriveClassificationSignals(evidence(message));
      expect(t.locatorNotFound).toBe(true);
      expect(t.assertionMismatch).toBe(false);
    }
  });

  it('reads a found element with a different value as an assertion mismatch', () => {
    const s = deriveClassificationSignals(evidence(TEXT_MISMATCH));
    expect(s.assertionMismatch).toBe(true);
    expect(s.locatorNotFound).toBe(false);
  });

  it('reads a page assertion with a different value as an assertion mismatch', () => {
    const s = deriveClassificationSignals(evidence(URL_MISMATCH));
    expect(s).toMatchObject({ assertionMismatch: true, locatorNotFound: false });
  });

  it('does not call a strict-mode violation (2 matches) "not found"', () => {
    const s = deriveClassificationSignals(evidence(STRICT_MODE));
    expect(s).toMatchObject({ locatorNotFound: false, assertionMismatch: false });
  });

  it('does not call a timeout on a found element "not found"', () => {
    const s = deriveClassificationSignals(evidence(CLICK_FOUND_BUT_TIMEOUT));
    expect(s.locatorNotFound).toBe(false);
    expect(s.assertionMismatch).toBe(false);
  });

  it('gives no locator or assertion signal for an environment error', () => {
    const s = deriveClassificationSignals(evidence(NAV_REFUSED));
    expect(s).toMatchObject({ locatorNotFound: false, assertionMismatch: false });
  });

  it('counts passes in history and a passing retry as variance', () => {
    expect(deriveClassificationSignals(evidence(CLICK_NOT_FOUND)).passesOnRecord).toBe(0);
    expect(
      deriveClassificationSignals(
        evidence(CLICK_NOT_FOUND, {
          historicalRuns: [{ status: 'failed' }, { status: 'passed' }, { status: 'flaky' }],
        }),
      ).passesOnRecord,
    ).toBe(2);
    expect(
      deriveClassificationSignals(evidence(CLICK_NOT_FOUND, { status: 'flaky' })).passesOnRecord,
    ).toBe(1);
  });

  it('ignores ANSI colour codes in the error text', () => {
    const coloured = TEXT_MISMATCH.replace('Expected:', '\u001b[2mExpected:\u001b[22m').replace(
      'Received:',
      '\u001b[31mReceived:\u001b[39m',
    );
    expect(deriveClassificationSignals(evidence(coloured)).assertionMismatch).toBe(true);
  });
});

describe('enforceClassificationRules', () => {
  it('zero historical passes + model says "flaky" -> not flaky (locator signal wins)', () => {
    const s = deriveClassificationSignals(
      evidence(CLICK_NOT_FOUND, { historicalRuns: [{ status: 'failed' }, { status: 'failed' }] }),
    );
    const { classification, applied } = enforceClassificationRules(model('flaky'), s);
    expect(classification.category).toBe('locator_broken');
    expect(classification.suggestedAction).toBe('heal_locator');
    expect(classification.signals).toContain('rule:flaky_requires_variance');
    expect(classification.reasoning).toContain('flaky_requires_variance');
    expect(applied).toEqual([
      expect.objectContaining({
        rule: 'flaky_requires_variance',
        effect: 'overridden',
        from: 'flaky',
        to: 'locator_broken',
      }),
    ]);
  });

  it('flaky with no pass and no strong signal becomes unknown for human review', () => {
    const s = deriveClassificationSignals(evidence(NAV_REFUSED));
    const { classification } = enforceClassificationRules(model('flaky'), s);
    expect(classification.category).toBe('unknown');
    expect(classification.suggestedAction).toBe('needs_human_review');
    expect(classification.confidence).toBeLessThanOrEqual(0.5);
  });

  it('flaky with no pass and an assertion mismatch becomes real_failure', () => {
    const s = deriveClassificationSignals(evidence(TEXT_MISMATCH));
    const { classification } = enforceClassificationRules(model('flaky'), s);
    expect(classification.category).toBe('real_failure');
    expect(classification.suggestedAction).toBe('create_defect');
  });

  it('keeps flaky when the test has passed before', () => {
    const s = deriveClassificationSignals(
      evidence(CLICK_NOT_FOUND, { historicalRuns: [{ status: 'passed' }] }),
    );
    const { classification, applied } = enforceClassificationRules(model('flaky'), s);
    expect(classification.category).toBe('flaky');
    expect(applied).toEqual([]);
  });

  it('locator-not-found overrides "unknown" to locator_broken', () => {
    const s = deriveClassificationSignals(evidence(CLICK_NOT_FOUND));
    const { classification, applied } = enforceClassificationRules(model('unknown', 0.4), s);
    expect(classification.category).toBe('locator_broken');
    expect(applied[0]).toMatchObject({ rule: 'locator_not_found', effect: 'overridden' });
  });

  it('locator-not-found lowers the confidence of a contradicting category', () => {
    const s = deriveClassificationSignals(evidence(CLICK_NOT_FOUND));
    const { classification, applied } = enforceClassificationRules(model('real_failure', 0.9), s);
    expect(classification.category).toBe('real_failure');
    expect(classification.confidence).toBe(0.5);
    expect(applied[0]).toMatchObject({
      rule: 'locator_not_found',
      effect: 'confidence_lowered',
      fromConfidence: 0.9,
      toConfidence: 0.5,
    });
  });

  it('assertion mismatch overrides locator_broken (the element was found)', () => {
    const s = deriveClassificationSignals(evidence(TEXT_MISMATCH));
    const { classification, applied } = enforceClassificationRules(model('locator_broken'), s);
    expect(classification.category).toBe('real_failure');
    expect(applied[0]).toMatchObject({ rule: 'assertion_value_mismatch', effect: 'overridden' });
  });

  it('assertion mismatch accepts real_failure and expectation_outdated as they are', () => {
    const s = deriveClassificationSignals(evidence(TEXT_MISMATCH));
    for (const category of ['real_failure', 'expectation_outdated'] as const) {
      const { classification, applied } = enforceClassificationRules(model(category, 0.9), s);
      expect(classification.category).toBe(category);
      expect(classification.confidence).toBe(0.9);
      expect(applied).toEqual([]);
    }
  });

  it('assertion mismatch lowers the confidence of "environmental"', () => {
    const s = deriveClassificationSignals(evidence(TEXT_MISMATCH));
    const { classification, applied } = enforceClassificationRules(model('environmental', 0.7), s);
    expect(classification.confidence).toBe(0.5);
    expect(applied[0]?.effect).toBe('confidence_lowered');
  });

  it('leaves backend_divergence alone when xray saw a fail signal', () => {
    const s = deriveClassificationSignals(
      evidence(CLICK_NOT_FOUND, { networkDiff: { hasFailSignal: true } }),
    );
    const { classification, applied } = enforceClassificationRules(
      model('backend_divergence', 0.9),
      s,
    );
    expect(classification.category).toBe('backend_divergence');
    expect(applied).toEqual([]);
  });

  it('does nothing when the model agrees with the signals', () => {
    const s = deriveClassificationSignals(evidence(CLICK_NOT_FOUND));
    const input = model('locator_broken', 0.9);
    const { classification, applied } = enforceClassificationRules(input, s);
    expect(classification).toEqual(input);
    expect(applied).toEqual([]);
  });
});

describe('describeClassificationSignals', () => {
  it('states the no-variance rule and the strong signal for the prompt', () => {
    const lines = describeClassificationSignals(
      deriveClassificationSignals(evidence(CLICK_NOT_FOUND)),
    ).join('\n');
    expect(lines).toMatch(/never passed/);
    expect(lines).toMatch(/must not be classified as flaky/);
    expect(lines).toMatch(/locator_broken/);
  });

  // OpenAI live run: telling the model to prefer expectation_outdated for a
  // never-passed test turned a real greeting bug into "outdated" four times.
  it('does not steer a never-passed test toward expectation_outdated', () => {
    const lines = describeClassificationSignals(
      deriveClassificationSignals(evidence(CLICK_NOT_FOUND)),
    ).join('\n');
    expect(lines).not.toMatch(/prefer expectation_outdated/);
  });
});

// Live test: a validation message that never appeared (a real bug) was read
// as a broken locator, healed to nothing and never filed.
describe('a missing assertion subject is ambiguous, not a broken locator', () => {
  it('marks expect(locator) "not found" as an asserted element missing', () => {
    expect(deriveClassificationSignals(evidence(VISIBLE_NOT_FOUND)).assertedElementMissing).toBe(
      true,
    );
    expect(deriveClassificationSignals(evidence(CLICK_NOT_FOUND)).assertedElementMissing).toBe(
      false,
    );
  });

  it('keeps real_failure at full confidence and does not force unknown to locator_broken', () => {
    const s = deriveClassificationSignals(evidence(VISIBLE_NOT_FOUND));
    const real = enforceClassificationRules(model('real_failure', 0.9), s);
    expect(real.classification).toMatchObject({ category: 'real_failure', confidence: 0.9 });
    expect(real.applied).toEqual([]);
    const unknown = enforceClassificationRules(model('unknown', 0.4), s);
    expect(unknown.classification.category).toBe('unknown');
  });

  it('tells the classifier the absence may be the bug', () => {
    const lines = describeClassificationSignals(
      deriveClassificationSignals(evidence(VISIBLE_NOT_FOUND)),
    ).join('\n');
    expect(lines).toMatch(/can itself be the bug/);
    expect(lines).not.toMatch(/Strong signal for locator_broken/);
  });
});

describe('backend_divergence without capture (live test)', () => {
  it('is overridden when xray recorded nothing for the test', () => {
    const s = deriveClassificationSignals(evidence(NAV_REFUSED));
    const { classification, applied } = enforceClassificationRules(
      model('backend_divergence', 0.5),
      s,
    );
    expect(classification.category).toBe('unknown');
    expect(applied[0]).toMatchObject({ rule: 'divergence_requires_capture' });
  });
  it('is kept when xray captured the test', () => {
    const s = deriveClassificationSignals(
      evidence(NAV_REFUSED, { networkDiff: { hasFailSignal: false } }),
    );
    const { classification } = enforceClassificationRules(model('backend_divergence', 0.5), s);
    expect(classification.category).toBe('backend_divergence');
  });
});
