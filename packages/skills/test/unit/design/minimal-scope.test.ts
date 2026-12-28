/**
 * Live test: `qaira test --scope minimal` still produced 7–22 scenarios. The
 * system prompt's mandatory boundary / error-handling / unauthorized rules
 * overrode the "minimal" footer, and nothing bounded the result. Minimal
 * scope now has its own coverage rules and the output is trimmed to a
 * minimal set: happy paths covering every requirement plus one negative.
 */
import { describe, expect, it } from 'vitest';
import type { DesignSpec, Scenario } from '@qaira/shared';
import { DesignApiInput, designApiSkill } from '../../../src/design/api.js';
import { DesignWebInput, designWebSkill } from '../../../src/design/web.js';

const ctx = {
  workflowId: 'wf',
  projectMemory: '',
  prior: {},
  auditLogger: null as never,
  llm: null as never,
};

function req(id: string) {
  return {
    id,
    description: `requirement ${id} for login`,
    type: 'functional' as const,
    category: 'auth' as const,
    priority: 'P0' as const,
    acceptanceCriteria: ['Given x, When y, Then z'],
    sourceText: 's',
  };
}

const risk = {
  perRequirement: [],
  overallLevel: 'MEDIUM' as const,
  overallRationale: 'r',
  selfReportedConfidence: 0.8,
};

function sc(
  id: string,
  testType: Scenario['testType'],
  requirementIds: string[],
  extra: Partial<Scenario> = {},
): Scenario {
  return {
    id,
    name: `${testType} ${id}`,
    requirementIds,
    preconditions: [],
    steps: ['User opens the page'],
    oracle: 'User sees the result',
    dataNeeds: [],
    priority: 'P1',
    riskLevel: 'MEDIUM',
    testType,
    automationSuitability: 0.9,
    designTechnique: 'equivalence_partitioning',
    ...extra,
  };
}

function spec(scenarios: Scenario[], reqIds: string[]): DesignSpec {
  return {
    featureName: 'login',
    suiteName: 'login',
    scenarios,
    coverageNotes: {
      requirementCoverage: reqIds.map((r) => ({
        requirementId: r,
        scenarioIds: scenarios.filter((s) => s.requirementIds.includes(r)).map((s) => s.id),
      })),
      gapsIdentified: [],
      designTechniquesUsed: ['equivalence_partitioning', 'boundary_value_analysis'],
    },
  };
}

const webInput = (scope: 'minimal' | 'standard'): DesignWebInput =>
  DesignWebInput.parse({
    requirements: [req('R1'), req('R2'), req('R3')],
    riskScore: risk,
    featureName: 'login',
    appContext: {},
    scope,
  });

const big = spec(
  [
    sc('S1', 'happy_path', ['R1']),
    sc('S2', 'boundary', ['R1'], { designTechnique: 'boundary_value_analysis' }),
    sc('S3', 'happy_path', ['R2', 'R3']),
    sc('S4', 'negative', ['R2'], { name: 'Wrong password is rejected' }),
    sc('S5', 'error_handling', ['R3']),
    sc('S6', 'happy_path', ['R2']),
    sc('S7', 'negative', ['R1']),
    sc('S8', 'boundary', ['R3']),
  ],
  ['R1', 'R2', 'R3'],
);

describe('design.web — minimal scope', () => {
  it('the system prompt drops the mandatory boundary/error-handling rules', () => {
    const minimal = designWebSkill.systemPrompt(ctx, webInput('minimal'));
    expect(minimal).not.toMatch(/At least one boundary scenario/);
    expect(minimal).not.toMatch(/At least one error_handling scenario/);
    expect(minimal).toMatch(/MINIMAL/);
    const standard = designWebSkill.systemPrompt(ctx, webInput('standard'));
    expect(standard).toMatch(/At least one boundary scenario/);
  });

  it('trims the output to happy paths covering every requirement plus one negative', () => {
    const out = designWebSkill.normalizeOutput!(
      { designSpec: big, selfReportedConfidence: 0.9, reasoning: 'r' },
      webInput('minimal'),
    );
    expect(out.designSpec.scenarios.map((s) => s.id)).toEqual(['S1', 'S3', 'S4']);
    // The coverage map names only kept scenarios.
    expect(out.designSpec.coverageNotes.requirementCoverage).toEqual([
      { requirementId: 'R1', scenarioIds: ['S1'] },
      { requirementId: 'R2', scenarioIds: ['S3', 'S4'] },
      { requirementId: 'R3', scenarioIds: ['S3'] },
    ]);
    expect(out.designSpec.coverageNotes.designTechniquesUsed).toEqual(['equivalence_partitioning']);
    // A trimmed minimal spec is not penalised for being small.
    expect(designWebSkill.confidenceFn(out, { input: webInput('minimal') } as never)).toBeCloseTo(
      0.9,
    );
  });

  it('leaves standard scope untouched', () => {
    const output = { designSpec: big, selfReportedConfidence: 0.9, reasoning: 'r' };
    expect(designWebSkill.normalizeOutput!(output, webInput('standard'))).toBe(output);
  });
});

describe('design.api — minimal scope', () => {
  const apiInput = (scope: 'minimal' | 'standard'): DesignApiInput =>
    DesignApiInput.parse({
      requirements: [req('R1')],
      riskScore: risk,
      featureName: 'products',
      apiContext: {
        baseUrl: 'https://api.example.test',
        authScheme: 'none',
        endpoints: [
          { method: 'GET', path: '/products', authRequired: false },
          { method: 'GET', path: '/products/{id}', authRequired: false },
        ],
      },
      scope,
    });

  const apiSpec = spec(
    [
      sc('A1', 'happy_path', ['R1'], { steps: ['GET /products'], oracle: '200' }),
      sc('A2', 'boundary', ['R1'], { steps: ['GET /products?page=0'], oracle: '400' }),
      sc('A3', 'negative', ['R1'], { steps: ['GET /products?sort=bogus'], oracle: '400' }),
      sc('A4', 'happy_path', ['R1'], { steps: ['GET /products/123'], oracle: '200' }),
      sc('A5', 'negative', ['R1'], { steps: ['GET /products/999999'], oracle: '404' }),
      sc('A6', 'boundary', ['R1'], { steps: ['GET /products/0'], oracle: '404' }),
      sc('A7', 'integration', ['R1'], {
        steps: ['GET /products', 'GET /products/1'],
        oracle: '200',
      }),
    ],
    ['R1'],
  );

  it('the system prompt drops the boundary floor and the 3-per-endpoint minimum', () => {
    const minimal = designApiSkill.systemPrompt(ctx, apiInput('minimal'));
    expect(minimal).not.toMatch(/COVERAGE FLOOR/);
    expect(minimal).not.toMatch(/at minimum 3 scenarios/);
    expect(designApiSkill.systemPrompt(ctx, apiInput('standard'))).toMatch(/COVERAGE FLOOR/);
  });

  it('asks for a negative only where the contract documents an error', () => {
    const minimal = designApiSkill.systemPrompt(ctx, apiInput('minimal'));
    expect(minimal).toMatch(/only where the contract defines one/);
    expect(minimal).toMatch(/design the happy path only/);
  });

  it('keeps preconditions to state the listed endpoints can create, in every scope', () => {
    for (const scope of ['minimal', 'standard', 'exhaustive'] as const) {
      const prompt = designApiSkill.systemPrompt(ctx, apiInput(scope));
      expect(prompt).toMatch(/Preconditions must be reachable through the contract/);
      expect(prompt).toMatch(/Never require fixtures, seed data or setup steps/);
    }
  });

  it('does not dent confidence for a missing negative the contract gives no error for', () => {
    const endpoints = (statuses: string[]): DesignApiInput =>
      DesignApiInput.parse({
        ...apiInput('minimal'),
        apiContext: {
          baseUrl: 'https://api.example.test',
          authScheme: 'none',
          endpoints: [
            { method: 'GET', path: '/products', authRequired: false, responseStatuses: statuses },
          ],
        },
      });
    const happyOnly = {
      designSpec: spec(
        [sc('A1', 'happy_path', ['R1'], { steps: ['GET /products'], oracle: '200' })],
        ['R1'],
      ),
      selfReportedConfidence: 0.9,
      reasoning: 'r',
    };
    const conf = (input: DesignApiInput): number =>
      designApiSkill.confidenceFn(happyOnly, { input } as never);
    // Only 200 documented: nothing to test negatively, so no penalty.
    expect(conf(endpoints(['200']))).toBeCloseTo(0.9);
    // A documented 400 makes a negative testable: missing it still costs.
    expect(conf(endpoints(['200', '400']))).toBeCloseTo(0.63);
  });

  it('keeps at most a happy path and a negative per endpoint', () => {
    const out = designApiSkill.normalizeOutput!(
      { designSpec: apiSpec, selfReportedConfidence: 0.9, reasoning: 'r' },
      apiInput('minimal'),
    );
    expect(out.designSpec.scenarios.map((s) => s.id)).toEqual(['A1', 'A3', 'A4', 'A5']);
    expect(designApiSkill.confidenceFn(out, { input: apiInput('minimal') } as never)).toBeCloseTo(
      0.9,
    );
  });
});

describe('design skills keep the requested feature name (live test: --feature-name ignored)', () => {
  it('sets designSpec.featureName to the input featureName', () => {
    const input = DesignWebInput.parse({
      requirements: [req('R1')],
      riskScore: risk,
      featureName: 'signup',
      appContext: {},
    });
    const out = designWebSkill.normalizeOutput!(
      { designSpec: { ...big, featureName: 'login' }, selfReportedConfidence: 0.9, reasoning: 'r' },
      input,
    );
    expect(out.designSpec.featureName).toBe('signup');
  });
});
