import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  RequirementsIntakeInput,
  requirementsIntakeSkill,
} from '../../../src/requirements/intake.js';
import { skills } from '../../../src/index.js';

const baseCtx = {
  workflowId: 'wf-test',
  projectMemory: '',
  prior: {},
  // Tests below only call systemPrompt / userPrompt / confidenceFn, never
  // the runner — so auditLogger / llm aren't touched.
  auditLogger: null as never,
  llm: null as never,
};

describe('requirementsIntakeSkill — metadata', () => {
  it('matches QAIRA_SkillPromptLibrary.md §1', () => {
    expect(requirementsIntakeSkill.id).toBe('requirements.intake');
    expect(requirementsIntakeSkill.phase).toBe('REQUIREMENTS');
    expect(requirementsIntakeSkill.modelTier).toBe(2);
    expect(requirementsIntakeSkill.allowedTools).toEqual([]);
  });

  it('is registered in the skills map under its id', () => {
    expect(skills['requirements.intake']).toBe(requirementsIntakeSkill);
  });
});

describe('RequirementsIntakeInput schema', () => {
  it('accepts a minimal valid input and defaults testType to web', () => {
    const parsed = RequirementsIntakeInput.parse({
      description: 'user signs up',
      command: 'test',
    });
    expect(parsed.testType).toBe('web');
    expect(parsed.command).toBe('test');
    expect(parsed.apiSpec).toBeUndefined();
  });

  it('accepts api type with apiSpec', () => {
    const parsed = RequirementsIntakeInput.parse({
      description: 'list pets',
      command: 'test',
      testType: 'api',
      apiSpec: 'openapi: 3.0.0\n',
    });
    expect(parsed.apiSpec).toContain('openapi');
  });

  it('rejects description shorter than 3 chars', () => {
    expect(() => RequirementsIntakeInput.parse({ description: 'ab', command: 'test' })).toThrow();
  });

  it('rejects unknown command', () => {
    expect(() =>
      RequirementsIntakeInput.parse({ description: 'sign up', command: 'design' }),
    ).toThrow();
  });

  it('rejects unknown testType', () => {
    expect(() =>
      RequirementsIntakeInput.parse({
        description: 'sign up',
        command: 'test',
        testType: 'mobile',
      }),
    ).toThrow();
  });
});

describe('Prompt composition', () => {
  it('system prompt injects projectMemory', () => {
    const ctx = { ...baseCtx, projectMemory: '## Risk Hotspots\n- auth flow\n' };
    const sys = requirementsIntakeSkill.systemPrompt(ctx, {
      description: 'x',
      command: 'test',
      testType: 'web',
    });
    expect(sys).toContain('## Risk Hotspots');
    expect(sys).toContain('auth flow');
  });

  it('system prompt has no leftover {placeholder} braces', () => {
    const sys = requirementsIntakeSkill.systemPrompt(baseCtx, {
      description: 'x',
      command: 'test',
      testType: 'web',
    });
    // Allow `{ ... }` snippets inside text (e.g. JSON in instructions)
    // but no Mustache-like single-token {snake_case} substitution leftovers.
    expect(sys).not.toMatch(/\{[a-z_]+\}/);
  });

  it('system prompt names the submit tool and forbids invented requirements', () => {
    const sys = requirementsIntakeSkill.systemPrompt(baseCtx, {
      description: 'x',
      command: 'test',
      testType: 'web',
    });
    expect(sys).toContain('submit');
    expect(sys).toMatch(/extracted, not imagined/i);
  });

  it('user prompt interpolates command, testType, description', () => {
    const user = requirementsIntakeSkill.userPrompt(baseCtx, {
      description: 'user signs up with email',
      command: 'test',
      testType: 'web',
    });
    expect(user).toContain('Command: test');
    expect(user).toContain('Test type: web');
    expect(user).toContain('user signs up with email');
  });

  it('user prompt OMITS the OpenAPI block when apiSpec is undefined', () => {
    const user = requirementsIntakeSkill.userPrompt(baseCtx, {
      description: 'x',
      command: 'test',
      testType: 'web',
    });
    expect(user).not.toContain('OpenAPI spec excerpt');
  });

  it('user prompt INCLUDES the OpenAPI block when apiSpec is supplied', () => {
    const user = requirementsIntakeSkill.userPrompt(baseCtx, {
      description: 'list pets',
      command: 'test',
      testType: 'api',
      apiSpec: 'openapi: 3.0.0\npaths: {}',
    });
    expect(user).toContain('OpenAPI spec excerpt');
    expect(user).toContain('openapi: 3.0.0');
  });

  it('user prompt truncates apiSpec to 4096 characters', () => {
    // Use a character that doesn't appear elsewhere in the static prompt
    // template (avoiding 'A' so "OpenAPI" doesn't get counted).
    const long = 'Z'.repeat(10_000);
    const user = requirementsIntakeSkill.userPrompt(baseCtx, {
      description: 'x',
      command: 'test',
      testType: 'api',
      apiSpec: long,
    });
    const zCount = (user.match(/Z/g) ?? []).length;
    expect(zCount).toBe(4096);
  });

  it('user prompt has no leftover {placeholder} braces', () => {
    const user = requirementsIntakeSkill.userPrompt(baseCtx, {
      description: 'x',
      command: 'test',
      testType: 'web',
    });
    expect(user).not.toMatch(/\{[a-z_]+\}/);
  });
});

describe('confidenceFn — vectors from QAIRA_SkillPromptLibrary.md §1', () => {
  function baseRequirement(id: string) {
    return {
      id,
      description: 'r',
      type: 'functional' as const,
      category: 'auth' as const,
      priority: 'P0' as const,
      acceptanceCriteria: ['c'],
      sourceText: 's',
    };
  }
  function ambiguity(blocking: boolean, id = 'A1') {
    return {
      id,
      type: 'ambiguous_term' as const,
      description: 'd',
      suggestedClarification: 'c',
      blocksWorkflow: blocking,
    };
  }
  // Stub confidence-context — the doc snippet doesn't actually use input or
  // modelMeta, so any shape works. Cast to any to avoid wiring full types.
  const confCtx = {
    input: { description: 'x', command: 'test' as const, testType: 'web' as const },
    modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
  };

  it('reported confidence × 1 × 1 when ≥2 reqs and no blocking ambiguities', () => {
    const out = {
      requirements: [baseRequirement('R1'), baseRequirement('R2')],
      ambiguities: [ambiguity(false)],
      detectedFeatureName: 'x',
      selfReportedConfidence: 0.9,
      reasoning: 'r',
    };
    expect(requirementsIntakeSkill.confidenceFn(out, confCtx)).toBeCloseTo(0.9);
  });

  it('sufficiency penalty 0.7 when only 1 requirement', () => {
    const out = {
      requirements: [baseRequirement('R1')],
      ambiguities: [],
      detectedFeatureName: 'x',
      selfReportedConfidence: 1,
      reasoning: 'r',
    };
    expect(requirementsIntakeSkill.confidenceFn(out, confCtx)).toBeCloseTo(0.7);
  });

  it('ambiguity penalty 0.8 per blocking ambiguity (one)', () => {
    const out = {
      requirements: [baseRequirement('R1'), baseRequirement('R2')],
      ambiguities: [ambiguity(true)],
      detectedFeatureName: 'x',
      selfReportedConfidence: 1,
      reasoning: 'r',
    };
    expect(requirementsIntakeSkill.confidenceFn(out, confCtx)).toBeCloseTo(0.8);
  });

  it('clamps to 0 when many blocking ambiguities drive penalty negative', () => {
    const out = {
      requirements: [baseRequirement('R1'), baseRequirement('R2')],
      ambiguities: Array.from({ length: 6 }, (_, i) => ambiguity(true, `A${i}`)),
      detectedFeatureName: 'x',
      selfReportedConfidence: 1,
      reasoning: 'r',
    };
    expect(requirementsIntakeSkill.confidenceFn(out, confCtx)).toBe(0);
  });

  it('clamps to 1 when reported is 1 with no penalties', () => {
    const out = {
      requirements: [baseRequirement('R1'), baseRequirement('R2')],
      ambiguities: [],
      detectedFeatureName: 'x',
      selfReportedConfidence: 1,
      reasoning: 'r',
    };
    expect(requirementsIntakeSkill.confidenceFn(out, confCtx)).toBe(1);
  });

  it('non-blocking ambiguities do NOT penalize confidence', () => {
    const out = {
      requirements: [baseRequirement('R1'), baseRequirement('R2')],
      ambiguities: [ambiguity(false), ambiguity(false, 'A2')],
      detectedFeatureName: 'x',
      selfReportedConfidence: 0.85,
      reasoning: 'r',
    };
    expect(requirementsIntakeSkill.confidenceFn(out, confCtx)).toBeCloseTo(0.85);
  });
});

describe('Schema interop with @qaira/shared output schema', () => {
  it('output schema is the shared RequirementsIntakeOutput (round-trips a doc-style example)', () => {
    const example = {
      requirements: [
        {
          id: 'R1',
          description: 'something',
          type: 'functional',
          category: 'auth',
          priority: 'P0',
          acceptanceCriteria: ['Given X, When Y, Then Z'],
          sourceText: 'something',
        },
      ],
      ambiguities: [],
      detectedFeatureName: 'a-feature',
      selfReportedConfidence: 0.75,
      reasoning: 'one requirement extracted',
    };
    expect(() => requirementsIntakeSkill.outputSchema.parse(example)).not.toThrow();
  });

  it('the local RequirementsIntakeInput is a Zod object', () => {
    expect(RequirementsIntakeInput).toBeInstanceOf(z.ZodObject);
  });
});
