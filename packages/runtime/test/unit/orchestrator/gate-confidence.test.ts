import { describe, expect, it } from 'vitest';
import { gateConfidence } from '../../../src/orchestrator/state-handlers/helpers.js';

function depsWith(entries: Array<{ event: string; skillId: string | null; payload: unknown }>) {
  return {
    workflow: { id: 'wf' },
    auditLogger: { listEntries: () => entries },
  } as never;
}

// OpenAI live run (Q6/O15): gpt-4o reports 0.90 for everything, and the
// design/writing gates read that raw value, so FULL mode never blocked.
describe('gateConfidence', () => {
  const output = { selfReportedConfidence: 0.9 };

  it("uses the runner's adjusted confidence for the triggering skill", () => {
    const deps = depsWith([
      { event: 'skill.completed', skillId: 'write.web', payload: { confidence: 0.81 } },
      { event: 'skill.completed', skillId: 'design.web', payload: { confidence: 0.42 } },
    ]);
    expect(gateConfidence(deps, 'design.web', output)).toBe(0.42);
  });

  it('uses the latest completion when the skill ran twice (a repair)', () => {
    const deps = depsWith([
      { event: 'skill.completed', skillId: 'write.web', payload: { confidence: 0.3 } },
      { event: 'skill.completed', skillId: 'write.web', payload: { confidence: 0.7 } },
    ]);
    expect(gateConfidence(deps, 'write.web', output)).toBe(0.7);
  });

  it('falls back to the self-reported confidence when nothing was recorded', () => {
    expect(gateConfidence(depsWith([]), 'design.web', output)).toBe(0.9);
  });
});
