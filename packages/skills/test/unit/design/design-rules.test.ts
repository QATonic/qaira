import { describe, expect, it } from 'vitest';
import {
  fabricatedCoverageCount,
  requirementCoverageFactor,
} from '../../../src/design/design-rules.js';

// Minimal DesignSpec-shaped object — only the fields the rules read.
function spec(
  scenarioIds: string[],
  coverage: Array<{ requirementId: string; scenarioIds: string[] }>,
) {
  return {
    scenarios: scenarioIds.map((id) => ({ id })),
    coverageNotes: { requirementCoverage: coverage },
  } as Parameters<typeof requirementCoverageFactor>[0];
}

describe('requirementCoverageFactor — verifies scenario ids ACTUALLY exist', () => {
  it('returns 1 when there are no requirements', () => {
    expect(requirementCoverageFactor(spec([], []), [])).toBe(1);
  });

  it('counts a requirement covered only if a listed scenario id really exists', () => {
    // R1 → S1 (exists), R2 → S2 (exists). Full coverage.
    const s = spec(
      ['S1', 'S2'],
      [
        { requirementId: 'R1', scenarioIds: ['S1'] },
        { requirementId: 'R2', scenarioIds: ['S2'] },
      ],
    );
    expect(requirementCoverageFactor(s, ['R1', 'R2'])).toBe(1);
  });

  it('does NOT credit a requirement whose scenario ids are fabricated', () => {
    // R1 claims coverage by S99 which is NOT in the scenarios array.
    const s = spec(['S1'], [{ requirementId: 'R1', scenarioIds: ['S99'] }]);
    expect(requirementCoverageFactor(s, ['R1'])).toBe(0); // 0/1 covered
  });

  it('partial coverage scales proportionally', () => {
    const s = spec(
      ['S1'],
      [
        { requirementId: 'R1', scenarioIds: ['S1'] }, // real
        { requirementId: 'R2', scenarioIds: ['S404'] }, // fabricated
      ],
    );
    expect(requirementCoverageFactor(s, ['R1', 'R2'])).toBe(0.5);
  });
});

describe('fabricatedCoverageCount', () => {
  it('counts coverage entries that point only at non-existent scenarios', () => {
    const s = spec(
      ['S1'],
      [
        { requirementId: 'R1', scenarioIds: ['S1'] }, // ok
        { requirementId: 'R2', scenarioIds: ['S99'] }, // fabricated
        { requirementId: 'R3', scenarioIds: ['S1', 'Sx'] }, // partly real → ok
      ],
    );
    expect(fabricatedCoverageCount(s)).toBe(1);
  });

  it('is 0 when every coverage entry references a real scenario', () => {
    const s = spec(['S1', 'S2'], [{ requirementId: 'R1', scenarioIds: ['S1', 'S2'] }]);
    expect(fabricatedCoverageCount(s)).toBe(0);
  });
});
