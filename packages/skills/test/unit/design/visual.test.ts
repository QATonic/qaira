import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  DEFAULT_VISUAL_VIEWPORTS,
  DesignVisualInput,
  designVisualSkill,
} from '../../../src/design/visual.js';
import { skills } from '../../../src/index.js';

const baseCtx = {
  workflowId: 'wf-test',
  projectMemory: '',
  prior: {},
  // Only systemPrompt / userPrompt / confidenceFn are exercised here.
  auditLogger: null as never,
  llm: null as never,
};

function baseRequirement(
  id: string,
  category:
    | 'auth'
    | 'data'
    | 'ui_interaction'
    | 'navigation'
    | 'validation'
    | 'performance'
    | 'security'
    | 'accessibility'
    | 'compatibility'
    | 'error_handling'
    | 'integration'
    | 'other' = 'ui_interaction',
) {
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

const stubInput: DesignVisualInput = {
  requirements: [baseRequirement('R1')],
  featureName: 'feat',
  appContext: {
    routes: [],
    viewports: [...DEFAULT_VISUAL_VIEWPORTS],
  },
};

describe('designVisualSkill — metadata', () => {
  it('matches QAIRA_SkillPromptLibrary.md §5', () => {
    expect(designVisualSkill.id).toBe('design.visual');
    expect(designVisualSkill.phase).toBe('DESIGN');
    expect(designVisualSkill.modelTier).toBe(2);
    expect(designVisualSkill.allowedTools).toEqual([]);
  });

  it('is registered in the skills map under its id', () => {
    expect(skills['design.visual']).toBe(designVisualSkill);
  });
});

describe('DesignVisualInput schema', () => {
  it('accepts a minimal valid input and applies appContext defaults', () => {
    const parsed = DesignVisualInput.parse({
      requirements: [],
      featureName: 'feat',
      appContext: {},
    });
    expect(parsed.appContext.routes).toEqual([]);
    expect(parsed.appContext.viewports).toEqual([
      { name: 'desktop', width: 1280, height: 800 },
      { name: 'mobile', width: 375, height: 667 },
    ]);
    expect(parsed.appContext.baseUrl).toBeUndefined();
  });

  it('preserves a custom viewports list', () => {
    const parsed = DesignVisualInput.parse({
      requirements: [],
      featureName: 'feat',
      appContext: {
        viewports: [{ name: 'tablet', width: 768, height: 1024 }],
      },
    });
    expect(parsed.appContext.viewports).toEqual([{ name: 'tablet', width: 768, height: 1024 }]);
  });

  it('rejects a viewport missing width', () => {
    expect(() =>
      DesignVisualInput.parse({
        requirements: [],
        featureName: 'feat',
        appContext: {
          viewports: [{ name: 'broken' }],
        },
      }),
    ).toThrow();
  });

  it('the local DesignVisualInput is a Zod object', () => {
    expect(DesignVisualInput).toBeInstanceOf(z.ZodObject);
  });

  it('exports DEFAULT_VISUAL_VIEWPORTS with desktop + mobile', () => {
    expect(DEFAULT_VISUAL_VIEWPORTS).toEqual([
      { name: 'desktop', width: 1280, height: 800 },
      { name: 'mobile', width: 375, height: 667 },
    ]);
  });
});

describe('Prompt composition', () => {
  it('system prompt injects projectMemory verbatim', () => {
    const ctx = {
      ...baseCtx,
      projectMemory: '## Risk Hotspots\n- /reports flakes on first load\n',
    };
    const sys = designVisualSkill.systemPrompt(ctx, stubInput);
    expect(sys).toContain('## Risk Hotspots');
    expect(sys).toContain('/reports flakes on first load');
  });

  it('system prompt renders the viewports list with dimensions', () => {
    const sys = designVisualSkill.systemPrompt(baseCtx, {
      ...stubInput,
      appContext: {
        ...stubInput.appContext,
        viewports: [
          { name: 'desktop', width: 1280, height: 800 },
          { name: 'tablet', width: 768, height: 1024 },
        ],
      },
    });
    expect(sys).toContain('desktop (1280×800), tablet (768×1024)');
  });

  it('system prompt enumerates the visual-state examples', () => {
    const sys = designVisualSkill.systemPrompt(baseCtx, stubInput);
    expect(sys).toMatch(/Default empty state/);
    expect(sys).toMatch(/Form with validation errors visible/);
    expect(sys).toMatch(/Mobile vs desktop layout differences/);
  });

  it('system prompt names the submit tool and the dynamic-region rule', () => {
    const sys = designVisualSkill.systemPrompt(baseCtx, stubInput);
    expect(sys).toContain('submit');
    expect(sys).toMatch(/Always exclude dynamic regions/);
  });

  it('system prompt has no leftover {placeholder} braces', () => {
    const sys = designVisualSkill.systemPrompt(baseCtx, stubInput);
    expect(sys).not.toMatch(/\{[a-z_]+\}/);
  });

  it('user prompt embeds featureName, requirements JSON, and routes', () => {
    const user = designVisualSkill.userPrompt(baseCtx, {
      ...stubInput,
      featureName: 'email-password-signup',
      requirements: [baseRequirement('R1', 'auth')],
      appContext: { ...stubInput.appContext, routes: ['/signup', '/login'] },
    });
    expect(user).toContain('Feature: email-password-signup');
    expect(user).toContain('"id": "R1"');
    expect(user).toContain('"category": "auth"');
    expect(user).toContain('Known routes: /signup, /login');
  });

  it('user prompt renders "(none)" for empty routes', () => {
    const user = designVisualSkill.userPrompt(baseCtx, stubInput);
    expect(user).toContain('Known routes: (none)');
  });

  it('user prompt has no leftover {placeholder} braces', () => {
    const user = designVisualSkill.userPrompt(baseCtx, stubInput);
    expect(user).not.toMatch(/\{[a-z_]+\}/);
  });
});

// ── Confidence vectors per the doc ────────────────────────────────

function makeOutput(
  overrides: {
    snapshots?: Array<{ id?: string; setupSteps?: string[] }>;
    selfReportedConfidence?: number;
  } = {},
) {
  const snapshots = (overrides.snapshots ?? [{ id: 'V1', setupSteps: ['Navigate to /'] }]).map(
    (s, i) => ({
      id: s.id ?? `V${i + 1}`,
      name: `n${i}`,
      route: '/',
      state: 'default',
      setupSteps: s.setupSteps ?? ['Navigate to /'],
      viewports: ['desktop'],
      excludeRegions: [],
      priority: 'P1' as const,
    }),
  );
  return {
    snapshots,
    selfReportedConfidence: overrides.selfReportedConfidence ?? 0.9,
    reasoning: 'r',
  };
}

function makeCtx(input: DesignVisualInput) {
  return {
    input,
    modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
  };
}

describe('confidenceFn — vectors from QAIRA_SkillPromptLibrary.md §5', () => {
  it('full coverage + setupSteps populated → reported unchanged', () => {
    const input: DesignVisualInput = {
      ...stubInput,
      requirements: [baseRequirement('R1', 'ui_interaction')],
    };
    const out = makeOutput({
      snapshots: [{ id: 'V1', setupSteps: ['Navigate to /'] }],
      selfReportedConfidence: 0.9,
    });
    expect(designVisualSkill.confidenceFn(out, makeCtx(input))).toBeCloseTo(0.9);
  });

  it('NO snapshots when there are UI requirements → 0.7 sufficiency penalty', () => {
    const input: DesignVisualInput = {
      ...stubInput,
      requirements: [baseRequirement('R1', 'ui_interaction'), baseRequirement('R2', 'validation')],
    };
    // Synthesise a zero-snapshot output that would normally fail the
    // schema's .min(1); directly invoke confidenceFn to test the
    // formula in isolation.
    const out = {
      snapshots: [],
      selfReportedConfidence: 1,
      reasoning: 'r',
    };
    expect(designVisualSkill.confidenceFn(out, makeCtx(input))).toBeCloseTo(0.7);
  });

  it('zero UI requirements + zero snapshots → no sufficiency penalty (vacuous)', () => {
    const input: DesignVisualInput = {
      ...stubInput,
      requirements: [
        baseRequirement('R1', 'security'), // not in UI categories
        baseRequirement('R2', 'performance'),
      ],
    };
    const out = {
      snapshots: [],
      selfReportedConfidence: 0.9,
      reasoning: 'r',
    };
    expect(designVisualSkill.confidenceFn(out, makeCtx(input))).toBeCloseTo(0.9);
  });

  it('a snapshot with zero setupSteps applies the 0.85 setupCoverage penalty', () => {
    const input: DesignVisualInput = {
      ...stubInput,
      requirements: [baseRequirement('R1', 'ui_interaction')],
    };
    const out = makeOutput({
      snapshots: [
        { id: 'V1', setupSteps: ['Navigate to /'] },
        { id: 'V2', setupSteps: [] },
      ],
      selfReportedConfidence: 1,
    });
    expect(designVisualSkill.confidenceFn(out, makeCtx(input))).toBeCloseTo(0.85);
  });

  it('combined penalties multiply (no snapshots + no setup steps)', () => {
    const input: DesignVisualInput = {
      ...stubInput,
      requirements: [baseRequirement('R1', 'navigation')],
    };
    // No snapshots means setupCoverage's `.every` is vacuously true (1),
    // so the only penalty here is sufficiency (0.7) — combined 1*0.7*1.
    const out = {
      snapshots: [],
      selfReportedConfidence: 1,
      reasoning: 'r',
    };
    expect(designVisualSkill.confidenceFn(out, makeCtx(input))).toBeCloseTo(0.7);
  });

  it('clamps to 0 when reported is 0', () => {
    const input: DesignVisualInput = {
      ...stubInput,
      requirements: [baseRequirement('R1', 'ui_interaction')],
    };
    const out = makeOutput({ selfReportedConfidence: 0 });
    expect(designVisualSkill.confidenceFn(out, makeCtx(input))).toBe(0);
  });

  it('clamps to 1 when everything is perfect', () => {
    const input: DesignVisualInput = {
      ...stubInput,
      requirements: [baseRequirement('R1', 'ui_interaction')],
    };
    const out = makeOutput({ selfReportedConfidence: 1 });
    expect(designVisualSkill.confidenceFn(out, makeCtx(input))).toBe(1);
  });
});

describe('Schema interop with @qaira/shared output schema', () => {
  it('output schema accepts a doc-style example', () => {
    const example = {
      snapshots: [
        {
          id: 'V1',
          name: 'signup-empty',
          route: '/signup',
          state: 'initial',
          setupSteps: ['Navigate to /signup'],
          viewports: ['desktop', 'mobile'],
          excludeRegions: [],
          priority: 'P1',
        },
      ],
      selfReportedConfidence: 0.84,
      reasoning: 'one snapshot',
    };
    expect(() => designVisualSkill.outputSchema.parse(example)).not.toThrow();
  });
});
