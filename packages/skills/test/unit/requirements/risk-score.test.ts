import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { RiskScoreInput, riskScoreSkill } from '../../../src/requirements/risk-score.js';
import { skills } from '../../../src/index.js';

const baseCtx = {
  workflowId: 'wf-test',
  projectMemory: '',
  prior: {},
  // Tests below only call systemPrompt / userPrompt / confidenceFn directly,
  // never the runner — so auditLogger / llm aren't touched.
  auditLogger: null as never,
  llm: null as never,
};

function baseRequirement(id: string, category: 'auth' | 'navigation' = 'navigation') {
  return {
    id,
    description: 'r',
    type: 'functional' as const,
    category,
    priority: 'P1' as const,
    acceptanceCriteria: ['Given x, When y, Then z'],
    sourceText: 's',
  };
}

const stubInput: RiskScoreInput = {
  requirements: [baseRequirement('R1')],
  projectContext: { riskHotspots: [], domainSensitivity: 'medium' },
};

describe('riskScoreSkill — metadata', () => {
  it('matches QAIRA_SkillPromptLibrary.md §2', () => {
    expect(riskScoreSkill.id).toBe('risk.score');
    expect(riskScoreSkill.phase).toBe('REQUIREMENTS');
    expect(riskScoreSkill.modelTier).toBe(2);
    expect(riskScoreSkill.allowedTools).toEqual([]);
  });

  it('is registered in the skills map under its id', () => {
    expect(skills['risk.score']).toBe(riskScoreSkill);
  });
});

describe('RiskScoreInput schema', () => {
  it('accepts a minimal valid input and applies projectContext defaults', () => {
    const parsed = RiskScoreInput.parse({
      requirements: [baseRequirement('R1')],
      projectContext: {},
    });
    expect(parsed.projectContext.riskHotspots).toEqual([]);
    expect(parsed.projectContext.domainSensitivity).toBe('medium');
  });

  it('accepts all four domainSensitivity values', () => {
    for (const level of ['low', 'medium', 'high', 'regulated'] as const) {
      const parsed = RiskScoreInput.parse({
        requirements: [],
        projectContext: { domainSensitivity: level },
      });
      expect(parsed.projectContext.domainSensitivity).toBe(level);
    }
  });

  it('rejects unknown domainSensitivity', () => {
    expect(() =>
      RiskScoreInput.parse({
        requirements: [],
        projectContext: { domainSensitivity: 'extreme' },
      }),
    ).toThrow();
  });

  it('accepts an empty requirements array (workflow proceeds with no scoring)', () => {
    expect(() =>
      RiskScoreInput.parse({
        requirements: [],
        projectContext: { riskHotspots: ['auth'], domainSensitivity: 'high' },
      }),
    ).not.toThrow();
  });

  it('preserves projectContext.riskHotspots verbatim', () => {
    const parsed = RiskScoreInput.parse({
      requirements: [],
      projectContext: { riskHotspots: ['auth flow', '/signup'], domainSensitivity: 'medium' },
    });
    expect(parsed.projectContext.riskHotspots).toEqual(['auth flow', '/signup']);
  });

  it('the local RiskScoreInput is a Zod object', () => {
    expect(RiskScoreInput).toBeInstanceOf(z.ZodObject);
  });
});

describe('Prompt composition', () => {
  it('system prompt injects riskHotspots from projectContext', () => {
    const input: RiskScoreInput = {
      requirements: [],
      projectContext: { riskHotspots: ['auth flow', '/checkout'], domainSensitivity: 'high' },
    };
    const sys = riskScoreSkill.systemPrompt(baseCtx, input);
    expect(sys).toContain('auth flow');
    expect(sys).toContain('/checkout');
    expect(sys).toContain('high');
  });

  it('system prompt renders "(none specified)" when riskHotspots is empty', () => {
    const sys = riskScoreSkill.systemPrompt(baseCtx, stubInput);
    expect(sys).toContain('(none specified)');
  });

  it('system prompt has no leftover {placeholder} braces', () => {
    const sys = riskScoreSkill.systemPrompt(baseCtx, stubInput);
    // Allow `{...}` snippets inside text (e.g. JSON in instructions) but no
    // Mustache-like {snake_case} substitution leftovers.
    expect(sys).not.toMatch(/\{[a-z_]+\}/);
  });

  it('system prompt names the submit tool and states the auth=HIGH rule', () => {
    const sys = riskScoreSkill.systemPrompt(baseCtx, stubInput);
    expect(sys).toContain('submit');
    expect(sys).toMatch(/Auth\/authz requirements are at minimum HIGH/);
    expect(sys).toMatch(/Financial transaction requirements are CRITICAL/);
  });

  it('user prompt embeds requirements as JSON', () => {
    const input: RiskScoreInput = {
      requirements: [baseRequirement('R1', 'auth')],
      projectContext: { riskHotspots: [], domainSensitivity: 'medium' },
    };
    const user = riskScoreSkill.userPrompt(baseCtx, input);
    expect(user).toContain('R1');
    expect(user).toContain('"category": "auth"');
    expect(user).toContain('Assign risk to each requirement');
  });

  it('user prompt has no leftover {placeholder} braces', () => {
    const user = riskScoreSkill.userPrompt(baseCtx, stubInput);
    expect(user).not.toMatch(/\{[a-z_]+\}/);
  });
});

describe('confidenceFn — vectors from QAIRA_SkillPromptLibrary.md §2', () => {
  function risk(id: string, factors: string[] = ['auth_or_authz']) {
    return {
      requirementId: id,
      level: 'HIGH' as const,
      factors: factors as never,
      rationale: 'r',
    };
  }
  function makeCtx(input: RiskScoreInput) {
    return {
      input,
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    };
  }

  it('full coverage + all factors → reported confidence unchanged', () => {
    const input: RiskScoreInput = {
      requirements: [baseRequirement('R1'), baseRequirement('R2')],
      projectContext: { riskHotspots: [], domainSensitivity: 'medium' },
    };
    const out = {
      perRequirement: [risk('R1'), risk('R2')],
      overallLevel: 'HIGH' as const,
      overallRationale: 'x',
      selfReportedConfidence: 0.86,
    };
    expect(riskScoreSkill.confidenceFn(out, makeCtx(input))).toBeCloseTo(0.86);
  });

  it('partial coverage halves the confidence (1 of 2 requirements scored)', () => {
    const input: RiskScoreInput = {
      requirements: [baseRequirement('R1'), baseRequirement('R2')],
      projectContext: { riskHotspots: [], domainSensitivity: 'medium' },
    };
    const out = {
      perRequirement: [risk('R1')],
      overallLevel: 'HIGH' as const,
      overallRationale: 'x',
      selfReportedConfidence: 1,
    };
    expect(riskScoreSkill.confidenceFn(out, makeCtx(input))).toBeCloseTo(0.5);
  });

  it('missing factors apply the 0.7 factorCoverage penalty', () => {
    const input: RiskScoreInput = {
      requirements: [baseRequirement('R1')],
      projectContext: { riskHotspots: [], domainSensitivity: 'medium' },
    };
    const out = {
      perRequirement: [risk('R1', [])],
      overallLevel: 'HIGH' as const,
      overallRationale: 'x',
      selfReportedConfidence: 1,
    };
    expect(riskScoreSkill.confidenceFn(out, makeCtx(input))).toBeCloseTo(0.7);
  });

  it('coverage is 1 when expected requirements set is empty', () => {
    const input: RiskScoreInput = {
      requirements: [],
      projectContext: { riskHotspots: [], domainSensitivity: 'medium' },
    };
    const out = {
      perRequirement: [],
      overallLevel: 'LOW' as const,
      overallRationale: 'no requirements',
      selfReportedConfidence: 0.95,
    };
    // Empty perRequirement vacuously satisfies "every has factors".
    expect(riskScoreSkill.confidenceFn(out, makeCtx(input))).toBeCloseTo(0.95);
  });

  it('clamps to [0, 1]', () => {
    const input: RiskScoreInput = {
      requirements: [baseRequirement('R1')],
      projectContext: { riskHotspots: [], domainSensitivity: 'medium' },
    };
    const out = {
      perRequirement: [risk('R1')],
      overallLevel: 'HIGH' as const,
      overallRationale: 'x',
      selfReportedConfidence: 1,
    };
    expect(riskScoreSkill.confidenceFn(out, makeCtx(input))).toBe(1);
  });
});

describe('Schema interop with @qaira/shared output schema', () => {
  it('output schema accepts a doc-style example', () => {
    const example = {
      perRequirement: [
        {
          requirementId: 'R1',
          level: 'HIGH',
          factors: ['auth_or_authz', 'user_data_pii', 'ux_visible'],
          rationale: 'Account creation handles PII.',
        },
      ],
      overallLevel: 'HIGH',
      overallRationale: 'Auth flow with PII.',
      selfReportedConfidence: 0.86,
    };
    expect(() => riskScoreSkill.outputSchema.parse(example)).not.toThrow();
  });
});
