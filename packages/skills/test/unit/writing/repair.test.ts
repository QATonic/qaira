/**
 * Live test H2: the writers now state the generated-test validator's rules up
 * front, and accept one repair attempt with the previous files and findings.
 */
import { describe, expect, it } from 'vitest';
import { WriteApiInput, writeApiSkill } from '../../../src/writing/api.js';
import { WriteWebInput, writeWebSkill } from '../../../src/writing/web.js';

const ctx = {
  workflowId: 'wf',
  projectMemory: '',
  prior: {},
  auditLogger: null as never,
  llm: null as never,
};
const designSpec = {
  featureName: 'f',
  suiteName: 's',
  scenarios: [
    {
      id: 'S1',
      name: 'n',
      requirementIds: ['R1'],
      preconditions: [],
      steps: ['s'],
      oracle: 'o',
      dataNeeds: [],
      priority: 'P1',
      riskLevel: 'LOW',
      testType: 'happy_path',
      automationSuitability: 0.9,
      designTechnique: 'equivalence_partitioning',
    },
  ],
  coverageNotes: { requirementCoverage: [], gapsIdentified: [], designTechniquesUsed: [] },
};
const repair = {
  previousFiles: [
    { path: 'tests/a.spec.ts', kind: 'spec', contents: 'await page.waitForTimeout(500);' },
  ],
  problems: [
    'tests/a.spec.ts:4:3 Wait for an observable condition instead of a fixed delay. (arbitrary_wait)',
  ],
};
const web = (extra: object = {}): WriteWebInput =>
  WriteWebInput.parse({ designSpec, appContext: { framework: 'playwright' }, ...extra });
const api = (extra: object = {}): WriteApiInput =>
  WriteApiInput.parse({
    designSpec,
    apiContext: { baseUrl: 'https://api.test', authScheme: 'none' },
    ...extra,
  });

describe('writers — validator rules and repair', () => {
  it('both system prompts state the validator rules', () => {
    for (const prompt of [
      writeWebSkill.systemPrompt(ctx, web()),
      writeApiSkill.systemPrompt(ctx, api()),
    ]) {
      expect(prompt).toMatch(/Never build tests in a loop/);
      expect(prompt).toMatch(/waitForTimeout/);
      expect(prompt).toMatch(/\.catch\(\(\) => \{\}\)/);
    }
  });

  it('write.api no longer tells the model to use test.fixme', () => {
    expect(writeApiSkill.systemPrompt(ctx, api())).not.toMatch(/insert a\s+`test\.fixme/);
  });

  it('the user prompt carries the findings and previous files only on a repair', () => {
    for (const [skill, plain, withRepair] of [
      [writeWebSkill, web(), web({ repair })],
      [writeApiSkill, api(), api({ repair })],
    ] as const) {
      expect(skill.userPrompt(ctx, plain as never)).not.toMatch(/REPAIR REQUEST/);
      const prompt = skill.userPrompt(ctx, withRepair as never);
      expect(prompt).toMatch(/REPAIR REQUEST/);
      expect(prompt).toContain(repair.problems[0]);
      expect(prompt).toContain('--- tests/a.spec.ts (spec)\nawait page.waitForTimeout(500);');
    }
  });
});

describe('writers — portable base URL and single outcomes (live test)', () => {
  it('write.api sets baseURL with an environment override, not a bare literal', () => {
    const prompt = writeApiSkill.systemPrompt(ctx, api());
    expect(prompt).toContain("process.env.API_BASE_URL ?? '<API base URL>'");
    expect(prompt).not.toMatch(/Use `test\.use\(\{ baseURL \}\)` at top/);
  });

  it('both writers forbid assertions that accept either outcome', () => {
    for (const prompt of [
      writeWebSkill.systemPrompt(ctx, web()),
      writeApiSkill.systemPrompt(ctx, api()),
    ]) {
      expect(prompt).toContain('Never accept alternatives');
    }
  });
});
