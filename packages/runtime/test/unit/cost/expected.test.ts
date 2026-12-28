import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EXPECTED_CENTS,
  EXPECTED_COST_BY_SKILL_CENTS,
  expectedCostCents,
} from '../../../src/cost/expected.js';

describe('expectedCostCents (F3 per-skill p50 table)', () => {
  it('returns the table value for a known skill id', () => {
    expect(expectedCostCents('design.web')).toBe(14);
    expect(expectedCostCents('write.api')).toBe(25);
    expect(expectedCostCents('classify.result')).toBe(2);
  });

  it('returns DEFAULT_EXPECTED_CENTS for unknown skill ids', () => {
    expect(expectedCostCents('custom.skill.not_in_v0_1')).toBe(DEFAULT_EXPECTED_CENTS);
    expect(expectedCostCents('')).toBe(DEFAULT_EXPECTED_CENTS);
  });

  it('covers every v0.1 skill id from the registry', () => {
    // The 12 v0.1 skill ids per QAIRA_MVP_PRD. Keep this in sync
    // when a skill is added (CLAUDE.md "When stuck" rule: don't
    // add skills beyond the 12 without explicit approval).
    const v01Skills = [
      'requirements.intake',
      'risk.score',
      'design.web',
      'design.api',
      'design.visual',
      'write.web',
      'write.api',
      'classify.result',
      'heal.locator',
      'defect.create',
      'explore.charter',
      'visual.diff',
    ];
    for (const s of v01Skills) {
      expect(
        EXPECTED_COST_BY_SKILL_CENTS[s],
        `EXPECTED_COST_BY_SKILL_CENTS missing entry for ${s}`,
      ).toBeDefined();
    }
  });

  it('all p50 values are positive integers ≤ 50 (under the default $0.50 cap)', () => {
    for (const [skill, cents] of Object.entries(EXPECTED_COST_BY_SKILL_CENTS)) {
      expect(Number.isInteger(cents), `${skill}: ${cents} is not an integer`).toBe(true);
      expect(cents, `${skill}: ${cents} is not positive`).toBeGreaterThan(0);
      expect(
        cents,
        `${skill}: ${cents} > 50 — single skill would tip default cap alone`,
      ).toBeLessThanOrEqual(50);
    }
  });
});
