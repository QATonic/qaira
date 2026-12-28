import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GATE_MATRIX,
  confidenceBucket,
  decideGateAction,
} from '../../../src/gates/decision-matrix.js';

describe('confidenceBucket', () => {
  it.each([
    [1.0, 'HIGH'],
    [0.85, 'HIGH'],
    [0.84, 'MEDIUM'],
    [0.6, 'MEDIUM'],
    [0.59, 'LOW'],
    [0, 'LOW'],
  ])('confidence %s → %s', (confidence, expected) => {
    expect(confidenceBucket(confidence)).toBe(expected);
  });
});

describe('decideGateAction — design_review default policy', () => {
  it('LITE + LOW risk + HIGH confidence → skip', () => {
    expect(
      decideGateAction({
        gateType: 'design_review',
        mode: 'LITE',
        riskLevel: 'LOW',
        confidence: 0.95,
      }),
    ).toBe('skip');
  });

  it('LITE + HIGH risk + MEDIUM confidence → review', () => {
    expect(
      decideGateAction({
        gateType: 'design_review',
        mode: 'LITE',
        riskLevel: 'HIGH',
        confidence: 0.7,
      }),
    ).toBe('review');
  });

  it('FULL + MEDIUM risk + MEDIUM confidence → review (matrix base)', () => {
    expect(
      decideGateAction({
        gateType: 'design_review',
        mode: 'FULL',
        riskLevel: 'MEDIUM',
        confidence: 0.7,
      }),
    ).toBe('review');
  });

  it('TRUST + HIGH risk + HIGH confidence → skip', () => {
    expect(
      decideGateAction({
        gateType: 'design_review',
        mode: 'TRUST',
        riskLevel: 'HIGH',
        confidence: 0.95,
      }),
    ).toBe('skip');
  });

  it('CRITICAL risk in TRUST mode is forced to review (never skipped)', () => {
    expect(
      decideGateAction({
        gateType: 'design_review',
        mode: 'TRUST',
        riskLevel: 'CRITICAL',
        confidence: 0.99,
      }),
    ).toBe('review');
  });

  it('CRITICAL risk in FULL mode → deep_review', () => {
    expect(
      decideGateAction({
        gateType: 'design_review',
        mode: 'FULL',
        riskLevel: 'CRITICAL',
        confidence: 0.7,
      }),
    ).toBe('deep_review');
  });
});

describe('decideGateAction — confidence-driven escalation/de-escalation', () => {
  it('LOW confidence escalates skip → notify (LITE + LOW risk + 0.4 confidence)', () => {
    expect(
      decideGateAction({
        gateType: 'design_review',
        mode: 'LITE',
        riskLevel: 'LOW',
        confidence: 0.4,
      }),
    ).toBe('notify');
  });

  it('LOW confidence escalates review → deep_review (LITE + HIGH risk + 0.4 confidence)', () => {
    expect(
      decideGateAction({
        gateType: 'design_review',
        mode: 'LITE',
        riskLevel: 'HIGH',
        confidence: 0.4,
      }),
    ).toBe('deep_review');
  });

  // V6-04: a model's own confidence never removes a review LITE or FULL promises.
  it.each([
    ['FULL', 'MEDIUM', 'design_review', 'review'],
    ['FULL', 'MEDIUM', 'writing_review', 'review'],
    ['FULL', 'HIGH', 'design_review', 'review'],
    ['FULL', 'CRITICAL', 'writing_review', 'deep_review'],
    ['LITE', 'HIGH', 'design_review', 'review'],
    ['LITE', 'HIGH', 'writing_review', 'review'],
  ] as const)(
    '%s + %s risk + 0.95 confidence keeps %s at %s',
    (mode, riskLevel, gateType, want) => {
      expect(decideGateAction({ gateType, mode, riskLevel, confidence: 0.95 })).toBe(want);
    },
  );

  it('HIGH confidence de-escalates review → notify in TRUST mode only', () => {
    expect(
      decideGateAction({
        gateType: 'defect_triage',
        mode: 'TRUST',
        riskLevel: 'MEDIUM',
        confidence: 0.95,
      }),
    ).toBe('notify');
  });

  it('HIGH confidence does NOT de-escalate notify below the floor', () => {
    // Base = notify; HIGH confidence would normally drop to skip, but
    // the floor is `notify`.
    expect(
      decideGateAction({
        gateType: 'design_review',
        mode: 'FULL',
        riskLevel: 'LOW',
        confidence: 0.95,
      }),
    ).toBe('notify');
  });

  it('LOW confidence + CRITICAL still escalates beyond the matrix floor', () => {
    expect(
      decideGateAction({
        gateType: 'design_review',
        mode: 'LITE',
        riskLevel: 'CRITICAL',
        confidence: 0.4,
      }),
    ).toBe('deep_review');
  });
});

describe('decideGateAction — defect_triage policy (gates more aggressively in LITE)', () => {
  it('LITE + LOW risk + HIGH confidence still reviews (defect_triage gates everything in LITE)', () => {
    expect(
      decideGateAction({
        gateType: 'defect_triage',
        mode: 'LITE',
        riskLevel: 'LOW',
        confidence: 0.95,
      }),
    ).toBe('review');
  });

  it('TRUST + LOW risk skips (only escalates on MEDIUM+ for defect_triage)', () => {
    expect(
      decideGateAction({
        gateType: 'defect_triage',
        mode: 'TRUST',
        riskLevel: 'LOW',
        confidence: 0.7,
      }),
    ).toBe('skip');
  });
});

describe('decideGateAction — project policy override', () => {
  it('overrides the base matrix for the matching (mode, risk) cell', () => {
    expect(
      decideGateAction({
        gateType: 'design_review',
        mode: 'LITE',
        riskLevel: 'LOW',
        confidence: 0.7,
        policy: { LITE: { LOW: 'review' } },
      }),
    ).toBe('review');
  });

  it('falls back to the base matrix for cells the override does not specify', () => {
    expect(
      decideGateAction({
        gateType: 'design_review',
        mode: 'LITE',
        riskLevel: 'HIGH',
        confidence: 0.7,
        policy: { LITE: { LOW: 'review' } }, // only LOW overridden
      }),
    ).toBe('review'); // matrix says review for HIGH
  });

  it('applies confidence adjustment AFTER the override (LOW conf escalates the override)', () => {
    expect(
      decideGateAction({
        gateType: 'design_review',
        mode: 'LITE',
        riskLevel: 'LOW',
        confidence: 0.4,
        policy: { LITE: { LOW: 'review' } },
      }),
    ).toBe('deep_review');
  });

  it('CRITICAL floor still wins even when override tries to skip', () => {
    expect(
      decideGateAction({
        gateType: 'design_review',
        mode: 'LITE',
        riskLevel: 'CRITICAL',
        confidence: 0.95,
        policy: { LITE: { CRITICAL: 'skip' } },
      }),
    ).toBe('review');
  });
});

describe('DEFAULT_GATE_MATRIX shape (Architecture §9.3 contract)', () => {
  it('covers all six gate types', () => {
    const types = Object.keys(DEFAULT_GATE_MATRIX).sort();
    expect(types).toEqual(
      [
        'defect_triage',
        'design_review',
        'execution_review',
        'healing_review',
        'visual_review',
        'writing_review',
      ].sort(),
    );
  });

  it('every gate type has all three modes', () => {
    for (const [gateType, modeMap] of Object.entries(DEFAULT_GATE_MATRIX)) {
      expect(Object.keys(modeMap).sort(), `${gateType}: modes`).toEqual(['FULL', 'LITE', 'TRUST']);
    }
  });

  it('every (gateType, mode) cell covers all four risk levels', () => {
    for (const [gateType, modeMap] of Object.entries(DEFAULT_GATE_MATRIX)) {
      for (const [mode, riskMap] of Object.entries(modeMap)) {
        expect(Object.keys(riskMap).sort(), `${gateType}/${mode}: risks`).toEqual([
          'CRITICAL',
          'HIGH',
          'LOW',
          'MEDIUM',
        ]);
      }
    }
  });
});
