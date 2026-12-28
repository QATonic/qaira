import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { DesignWebInput, designWebSkill } from '../../../src/design/web.js';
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

function baseRequirement(id: string, category: 'auth' | 'navigation' = 'auth') {
  return {
    id,
    description: 'r',
    type: 'functional' as const,
    category,
    priority: 'P0' as const,
    acceptanceCriteria: ['Given x, When y, Then z'],
    sourceText: 's',
  };
}

const baseRiskScore = {
  perRequirement: [
    {
      requirementId: 'R1',
      level: 'HIGH' as const,
      factors: ['auth_or_authz' as const],
      rationale: 'r',
    },
  ],
  overallLevel: 'HIGH' as const,
  overallRationale: 'r',
  selfReportedConfidence: 0.86,
};

const stubInput: DesignWebInput = {
  requirements: [baseRequirement('R1')],
  riskScore: baseRiskScore,
  featureName: 'feat',
  appContext: { knownSelectors: [], locatorPreference: ['data-testid', 'role', 'text'] },
};

describe('designWebSkill — metadata', () => {
  it('matches QAIRA_SkillPromptLibrary.md §3', () => {
    expect(designWebSkill.id).toBe('design.web');
    expect(designWebSkill.phase).toBe('DESIGN');
    expect(designWebSkill.modelTier).toBe(2);
    expect(designWebSkill.allowedTools).toEqual([]);
  });

  it('is registered in the skills map under its id', () => {
    expect(skills['design.web']).toBe(designWebSkill);
  });
});

describe('DesignWebInput schema', () => {
  it('accepts a minimal valid input and applies appContext defaults', () => {
    const parsed = DesignWebInput.parse({
      requirements: [baseRequirement('R1')],
      riskScore: baseRiskScore,
      featureName: 'feat',
      appContext: {},
    });
    expect(parsed.appContext.knownSelectors).toEqual([]);
    expect(parsed.appContext.locatorPreference).toEqual(['data-testid', 'role', 'text']);
    expect(parsed.appContext.baseUrl).toBeUndefined();
  });

  it('preserves a custom locatorPreference order', () => {
    const parsed = DesignWebInput.parse({
      requirements: [],
      riskScore: baseRiskScore,
      featureName: 'feat',
      appContext: { locatorPreference: ['role', 'data-testid', 'text'] },
    });
    expect(parsed.appContext.locatorPreference).toEqual(['role', 'data-testid', 'text']);
  });

  it('accepts an optional baseUrl when provided', () => {
    const parsed = DesignWebInput.parse({
      requirements: [],
      riskScore: baseRiskScore,
      featureName: 'feat',
      appContext: { baseUrl: 'https://example.com' },
    });
    expect(parsed.appContext.baseUrl).toBe('https://example.com');
  });

  it('rejects a riskScore missing required fields', () => {
    expect(() =>
      DesignWebInput.parse({
        requirements: [],
        riskScore: { perRequirement: [], overallLevel: 'LOW' },
        featureName: 'feat',
        appContext: {},
      }),
    ).toThrow();
  });

  it('the local DesignWebInput is a Zod object', () => {
    expect(DesignWebInput).toBeInstanceOf(z.ZodObject);
  });

  // F4: design scope.
  it('defaults scope to "standard" when omitted (back-compat with golden tests)', () => {
    const parsed = DesignWebInput.parse({
      requirements: [],
      riskScore: baseRiskScore,
      featureName: 'feat',
      appContext: {},
    });
    expect(parsed.scope).toBe('standard');
  });

  it('accepts scope=minimal | standard | exhaustive', () => {
    for (const scope of ['minimal', 'standard', 'exhaustive'] as const) {
      const parsed = DesignWebInput.parse({
        requirements: [],
        riskScore: baseRiskScore,
        featureName: 'feat',
        appContext: {},
        scope,
      });
      expect(parsed.scope).toBe(scope);
    }
  });

  it('rejects an unknown scope value', () => {
    expect(() =>
      DesignWebInput.parse({
        requirements: [],
        riskScore: baseRiskScore,
        featureName: 'feat',
        appContext: {},
        scope: 'exhaustive-plus',
      }),
    ).toThrow();
  });
});

describe('F4: scope-aware user-prompt footer', () => {
  const baseInput = {
    requirements: [],
    riskScore: baseRiskScore,
    featureName: 'feat',
    appContext: { knownSelectors: [], locatorPreference: ['data-testid', 'role', 'text'] },
  };

  it('"minimal" scope nudges toward ≤3 scenarios + skip exhaustive techniques', () => {
    const ctx = { ...baseCtx };
    const input = DesignWebInput.parse({ ...baseInput, scope: 'minimal' });
    const userPrompt = designWebSkill.userPrompt(ctx, input);
    expect(userPrompt).toMatch(/MINIMAL DesignSpec/);
    expect(userPrompt).toMatch(/1 happy_path \+ 1 negative/);
    expect(userPrompt).toMatch(/Skip pairwise, decision tables/);
  });

  it('"exhaustive" scope nudges toward every formal technique', () => {
    const ctx = { ...baseCtx };
    const input = DesignWebInput.parse({ ...baseInput, scope: 'exhaustive' });
    const userPrompt = designWebSkill.userPrompt(ctx, input);
    expect(userPrompt).toMatch(/EXHAUSTIVE DesignSpec/);
    expect(userPrompt).toMatch(/boundary_value_analysis, decision_table, state_transition/);
  });

  it('"standard" scope renders the original comprehensive footer', () => {
    const ctx = { ...baseCtx };
    const input = DesignWebInput.parse({ ...baseInput, scope: 'standard' });
    const userPrompt = designWebSkill.userPrompt(ctx, input);
    expect(userPrompt).toMatch(/Generate a comprehensive DesignSpec/);
    expect(userPrompt).not.toMatch(/MINIMAL|EXHAUSTIVE/);
  });

  it('omitting scope produces the "standard" footer (back-compat)', () => {
    const ctx = { ...baseCtx };
    const input = DesignWebInput.parse(baseInput);
    const userPrompt = designWebSkill.userPrompt(ctx, input);
    expect(userPrompt).toMatch(/Generate a comprehensive DesignSpec/);
  });
});

describe('Prompt composition', () => {
  it('system prompt injects projectMemory verbatim', () => {
    const ctx = { ...baseCtx, projectMemory: '## Risk Hotspots\n- auth flow\n' };
    const sys = designWebSkill.systemPrompt(ctx, stubInput);
    expect(sys).toContain('## Risk Hotspots');
    expect(sys).toContain('auth flow');
  });

  it('system prompt renders the locator-preference list', () => {
    const sys = designWebSkill.systemPrompt(baseCtx, {
      ...stubInput,
      appContext: { ...stubInput.appContext, locatorPreference: ['role', 'data-testid'] },
    });
    expect(sys).toContain('role, data-testid');
  });

  it('system prompt has no leftover {placeholder} braces', () => {
    const sys = designWebSkill.systemPrompt(baseCtx, stubInput);
    // Allow `{...}` snippets inside text but no Mustache-like substitutions.
    expect(sys).not.toMatch(/\{[a-z_]+\}/);
  });

  it('system prompt names the submit tool and forbids code generation', () => {
    const sys = designWebSkill.systemPrompt(baseCtx, stubInput);
    expect(sys).toContain('submit');
    expect(sys).toMatch(/do not include any code/i);
    expect(sys).toMatch(/DESIGN tests, not to write test code/i);
  });

  it('user prompt embeds featureName, requirements, riskScore, and appContext', () => {
    const input: DesignWebInput = {
      ...stubInput,
      featureName: 'email-password-signup',
      requirements: [baseRequirement('R1')],
      appContext: {
        ...stubInput.appContext,
        baseUrl: 'https://app.example.com',
        knownSelectors: ['[data-testid="signup"]'],
      },
    };
    const user = designWebSkill.userPrompt(baseCtx, input);
    expect(user).toContain('Feature: email-password-signup');
    expect(user).toContain('"id": "R1"');
    expect(user).toContain('"overallLevel": "HIGH"');
    expect(user).toContain('https://app.example.com');
    expect(user).toContain('[data-testid="signup"]');
  });

  it('user prompt renders "(unspecified)" baseUrl when omitted', () => {
    const user = designWebSkill.userPrompt(baseCtx, stubInput);
    expect(user).toContain('Base URL: (unspecified)');
  });

  it('user prompt renders "(none)" knownSelectors when empty', () => {
    const user = designWebSkill.userPrompt(baseCtx, stubInput);
    expect(user).toContain('Known selectors: (none)');
  });

  it('user prompt has no leftover {placeholder} braces', () => {
    const user = designWebSkill.userPrompt(baseCtx, stubInput);
    expect(user).not.toMatch(/\{[a-z_]+\}/);
  });
});

// ── Confidence vectors per the doc ────────────────────────────────────

function makeOutput(overrides: {
  scenarios?: Array<{
    id: string;
    requirementIds?: string[];
    testType?:
      | 'happy_path'
      | 'negative'
      | 'boundary'
      | 'integration'
      | 'error_handling'
      | 'state_transition';
    designTechnique?: string;
  }>;
  techniques?: string[];
  selfReportedConfidence?: number;
  coverage?: Array<{ requirementId: string; scenarioIds: string[] }>;
}) {
  const scenarios = (overrides.scenarios ?? [{ id: 'S1' }]).map((s) => ({
    id: s.id,
    name: 'n',
    requirementIds: s.requirementIds ?? ['R1'],
    preconditions: [],
    steps: ['s'],
    oracle: 'o',
    dataNeeds: [],
    priority: 'P1' as const,
    riskLevel: 'MEDIUM' as const,
    testType: (s.testType ?? 'happy_path') as
      | 'happy_path'
      | 'negative'
      | 'boundary'
      | 'integration'
      | 'error_handling'
      | 'state_transition',
    automationSuitability: 0.8,
    designTechnique: (s.designTechnique ?? 'equivalence_partitioning') as
      | 'equivalence_partitioning'
      | 'boundary_value_analysis'
      | 'decision_table'
      | 'state_transition'
      | 'pairwise_combinatorial'
      | 'error_guessing'
      | 'exploratory_charter',
  }));
  return {
    designSpec: {
      featureName: 'f',
      suiteName: 'f/suite',
      scenarios,
      coverageNotes: {
        requirementCoverage: overrides.coverage ?? [{ requirementId: 'R1', scenarioIds: ['S1'] }],
        gapsIdentified: [],
        designTechniquesUsed: (overrides.techniques ?? ['equivalence_partitioning']) as Array<
          | 'equivalence_partitioning'
          | 'boundary_value_analysis'
          | 'decision_table'
          | 'state_transition'
          | 'pairwise_combinatorial'
          | 'error_guessing'
          | 'exploratory_charter'
        >,
      },
    },
    selfReportedConfidence: overrides.selfReportedConfidence ?? 0.9,
    reasoning: 'r',
  };
}

function makeCtx(input: DesignWebInput) {
  return {
    input,
    modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
  };
}

describe('confidenceFn — vectors from QAIRA_SkillPromptLibrary.md §3', () => {
  it('full coverage + 3+ scenarios + ≥2 techniques + negative present → reported unchanged', () => {
    const input: DesignWebInput = {
      ...stubInput,
      requirements: [baseRequirement('R1'), baseRequirement('R2')],
    };
    const out = makeOutput({
      scenarios: [
        { id: 'S1', requirementIds: ['R1'], testType: 'happy_path' },
        { id: 'S2', requirementIds: ['R1'], testType: 'negative' },
        { id: 'S3', requirementIds: ['R2'], testType: 'happy_path' },
      ],
      techniques: ['equivalence_partitioning', 'decision_table'],
      coverage: [
        { requirementId: 'R1', scenarioIds: ['S1', 'S2'] },
        { requirementId: 'R2', scenarioIds: ['S3'] },
      ],
      selfReportedConfidence: 0.9,
    });
    expect(designWebSkill.confidenceFn(out, makeCtx(input))).toBeCloseTo(0.9);
  });

  it('R-COV: missing one of two requirements halves the requirement-coverage factor', () => {
    const input: DesignWebInput = {
      ...stubInput,
      requirements: [baseRequirement('R1'), baseRequirement('R2')],
    };
    const out = makeOutput({
      scenarios: [
        { id: 'S1', requirementIds: ['R1'], testType: 'happy_path' },
        { id: 'S2', requirementIds: ['R1'], testType: 'negative' },
        { id: 'S3', requirementIds: ['R1'], testType: 'happy_path' },
      ],
      techniques: ['equivalence_partitioning', 'decision_table'],
      coverage: [{ requirementId: 'R1', scenarioIds: ['S1', 'S2', 'S3'] }],
      selfReportedConfidence: 1,
    });
    expect(designWebSkill.confidenceFn(out, makeCtx(input))).toBeCloseTo(0.5);
  });

  it('R-COV: a coverage entry with empty scenarioIds counts as uncovered', () => {
    const input: DesignWebInput = {
      ...stubInput,
      requirements: [baseRequirement('R1'), baseRequirement('R2')],
    };
    const out = makeOutput({
      scenarios: [
        { id: 'S1', requirementIds: ['R1'], testType: 'happy_path' },
        { id: 'S2', requirementIds: ['R1'], testType: 'negative' },
        { id: 'S3', requirementIds: ['R1'], testType: 'happy_path' },
      ],
      techniques: ['equivalence_partitioning', 'decision_table'],
      coverage: [
        { requirementId: 'R1', scenarioIds: ['S1', 'S2', 'S3'] },
        { requirementId: 'R2', scenarioIds: [] },
      ],
      selfReportedConfidence: 1,
    });
    expect(designWebSkill.confidenceFn(out, makeCtx(input))).toBeCloseTo(0.5);
  });

  it('R-NEG: >1 reqs and no negative scenario applies a 0.8 factor', () => {
    const input: DesignWebInput = {
      ...stubInput,
      requirements: [baseRequirement('R1'), baseRequirement('R2')],
    };
    const out = makeOutput({
      scenarios: [
        { id: 'S1', requirementIds: ['R1'], testType: 'happy_path' },
        { id: 'S2', requirementIds: ['R2'], testType: 'happy_path' },
        { id: 'S3', requirementIds: ['R2'], testType: 'boundary' },
      ],
      techniques: ['equivalence_partitioning', 'boundary_value_analysis'],
      coverage: [
        { requirementId: 'R1', scenarioIds: ['S1'] },
        { requirementId: 'R2', scenarioIds: ['S2', 'S3'] },
      ],
      selfReportedConfidence: 1,
    });
    expect(designWebSkill.confidenceFn(out, makeCtx(input))).toBeCloseTo(0.8);
  });

  it('R-NEG: single-requirement workflow without a negative is NOT penalised', () => {
    const input: DesignWebInput = { ...stubInput, requirements: [baseRequirement('R1')] };
    const out = makeOutput({
      scenarios: [
        { id: 'S1', requirementIds: ['R1'], testType: 'happy_path' },
        { id: 'S2', requirementIds: ['R1'], testType: 'boundary' },
        { id: 'S3', requirementIds: ['R1'], testType: 'error_handling' },
      ],
      techniques: ['equivalence_partitioning', 'boundary_value_analysis'],
      coverage: [{ requirementId: 'R1', scenarioIds: ['S1', 'S2', 'S3'] }],
      selfReportedConfidence: 1,
    });
    expect(designWebSkill.confidenceFn(out, makeCtx(input))).toBeCloseTo(1);
  });

  it('R-COUNT: <3 scenarios applies a 0.7 sufficiency factor', () => {
    const input: DesignWebInput = { ...stubInput, requirements: [baseRequirement('R1')] };
    const out = makeOutput({
      scenarios: [
        { id: 'S1', requirementIds: ['R1'], testType: 'happy_path' },
        { id: 'S2', requirementIds: ['R1'], testType: 'negative' },
      ],
      techniques: ['equivalence_partitioning', 'decision_table'],
      coverage: [{ requirementId: 'R1', scenarioIds: ['S1', 'S2'] }],
      selfReportedConfidence: 1,
    });
    expect(designWebSkill.confidenceFn(out, makeCtx(input))).toBeCloseTo(0.7);
  });

  it('R-DIV: a single technique applies a 0.85 diversity factor', () => {
    const input: DesignWebInput = { ...stubInput, requirements: [baseRequirement('R1')] };
    const out = makeOutput({
      scenarios: [
        { id: 'S1', requirementIds: ['R1'], testType: 'happy_path' },
        { id: 'S2', requirementIds: ['R1'], testType: 'negative' },
        { id: 'S3', requirementIds: ['R1'], testType: 'boundary' },
      ],
      techniques: ['equivalence_partitioning'],
      coverage: [{ requirementId: 'R1', scenarioIds: ['S1', 'S2', 'S3'] }],
      selfReportedConfidence: 1,
    });
    expect(designWebSkill.confidenceFn(out, makeCtx(input))).toBeCloseTo(0.85);
  });

  it('combined penalties multiply (no negative + only 2 scenarios + single technique)', () => {
    const input: DesignWebInput = {
      ...stubInput,
      requirements: [baseRequirement('R1'), baseRequirement('R2')],
    };
    const out = makeOutput({
      scenarios: [
        { id: 'S1', requirementIds: ['R1'], testType: 'happy_path' },
        { id: 'S2', requirementIds: ['R2'], testType: 'happy_path' },
      ],
      techniques: ['equivalence_partitioning'],
      coverage: [
        { requirementId: 'R1', scenarioIds: ['S1'] },
        { requirementId: 'R2', scenarioIds: ['S2'] },
      ],
      selfReportedConfidence: 1,
    });
    // 1 * 1 * 0.8 (R-NEG) * 0.7 (R-COUNT) * 0.85 (R-DIV) = 0.476
    expect(designWebSkill.confidenceFn(out, makeCtx(input))).toBeCloseTo(0.476);
  });

  it('clamps to 1 when reported is 1 with no penalties', () => {
    const input: DesignWebInput = { ...stubInput, requirements: [baseRequirement('R1')] };
    const out = makeOutput({
      scenarios: [
        { id: 'S1', requirementIds: ['R1'], testType: 'happy_path' },
        { id: 'S2', requirementIds: ['R1'], testType: 'boundary' },
        { id: 'S3', requirementIds: ['R1'], testType: 'error_handling' },
      ],
      techniques: ['equivalence_partitioning', 'boundary_value_analysis'],
      coverage: [{ requirementId: 'R1', scenarioIds: ['S1', 'S2', 'S3'] }],
      selfReportedConfidence: 1,
    });
    expect(designWebSkill.confidenceFn(out, makeCtx(input))).toBe(1);
  });

  it('coverage is 1 when expected requirements set is empty', () => {
    const input: DesignWebInput = { ...stubInput, requirements: [] };
    const out = makeOutput({
      scenarios: [
        { id: 'S1', requirementIds: [], testType: 'happy_path' },
        { id: 'S2', requirementIds: [], testType: 'boundary' },
        { id: 'S3', requirementIds: [], testType: 'error_handling' },
      ],
      techniques: ['equivalence_partitioning', 'boundary_value_analysis'],
      coverage: [],
      selfReportedConfidence: 0.9,
    });
    expect(designWebSkill.confidenceFn(out, makeCtx(input))).toBeCloseTo(0.9);
  });
});

describe('Schema interop with @qaira/shared output schema', () => {
  it('output schema accepts a doc-style example', () => {
    const example = makeOutput({
      scenarios: [
        { id: 'S1', testType: 'happy_path' },
        { id: 'S2', testType: 'negative' },
        { id: 'S3', testType: 'boundary' },
      ],
      techniques: ['equivalence_partitioning', 'decision_table'],
    });
    expect(() => designWebSkill.outputSchema.parse(example)).not.toThrow();
  });
});
