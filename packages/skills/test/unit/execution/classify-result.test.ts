import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  ClassifyResultInput,
  classifyResultSkill,
} from '../../../src/execution/classify-result.js';
import { skills } from '../../../src/index.js';

const baseCtx = {
  workflowId: 'wf-test',
  projectMemory: '',
  prior: {},
  // Only systemPrompt / userPrompt / confidenceFn are exercised here.
  auditLogger: null as never,
  llm: null as never,
};

const stubInput: ClassifyResultInput = {
  testResult: {
    file: 'tests/x.spec.ts',
    name: 'S1: a test',
    status: 'failed',
    durationMs: 1000,
    attachments: [],
    historicalRuns: [],
  },
};

function confCtx(input: ClassifyResultInput) {
  return {
    input,
    modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
  };
}

describe('classifyResultSkill — metadata', () => {
  it('matches QAIRA_SkillPromptLibrary.md §9', () => {
    expect(classifyResultSkill.id).toBe('classify.result');
    expect(classifyResultSkill.phase).toBe('EXECUTION');
    expect(classifyResultSkill.modelTier).toBe(2);
    expect(classifyResultSkill.allowedTools).toEqual([]);
  });

  it('is registered in the skills map under its id', () => {
    expect(skills['classify.result']).toBe(classifyResultSkill);
  });
});

describe('ClassifyResultInput schema', () => {
  it('accepts a minimal valid input and applies defaults', () => {
    const parsed = ClassifyResultInput.parse({
      testResult: {
        file: 'tests/x.spec.ts',
        name: 'S1',
        status: 'failed',
        durationMs: 1000,
      },
    });
    expect(parsed.testResult.attachments).toEqual([]);
    expect(parsed.testResult.historicalRuns).toEqual([]);
    expect(parsed.designSpec).toBeUndefined();
  });

  it('rejects a status not in the TestResult vocab', () => {
    expect(() =>
      ClassifyResultInput.parse({
        testResult: {
          file: 'x',
          name: 'S1',
          status: 'errored',
          durationMs: 0,
        },
      }),
    ).toThrow();
  });

  it('accepts an optional error block with message + stack', () => {
    const parsed = ClassifyResultInput.parse({
      testResult: {
        file: 'x',
        name: 'S1',
        status: 'failed',
        durationMs: 1000,
        error: { message: 'boom', stack: 'at x:1:1' },
      },
    });
    expect(parsed.testResult.error?.message).toBe('boom');
  });

  it('the local ClassifyResultInput is a Zod object', () => {
    expect(ClassifyResultInput).toBeInstanceOf(z.ZodObject);
  });

  it('accepts an optional networkDiff (xray) block', () => {
    const parsed = ClassifyResultInput.parse({
      testResult: { file: 'x', name: 'S1', status: 'failed', durationMs: 1 },
      networkDiff: { summary: '- [ERROR_RESPONSE] /api/cart 500', hasFailSignal: true },
    });
    expect(parsed.networkDiff?.hasFailSignal).toBe(true);
  });
});

describe('Prompt composition — networkDiff (xray)', () => {
  it('user prompt embeds the network divergence summary when present', () => {
    const user = classifyResultSkill.userPrompt(baseCtx, {
      testResult: {
        file: 'x',
        name: 'S1',
        status: 'failed',
        durationMs: 1,
        attachments: [],
        historicalRuns: [],
      },
      networkDiff: {
        summary: '- [ERROR_RESPONSE] GET api.test/cart returned 500',
        hasFailSignal: true,
      },
    });
    expect(user).toContain('Network divergence');
    expect(user).toContain('FAIL-SIGNAL present');
    expect(user).toContain('ERROR_RESPONSE');
  });

  it('user prompt omits the network section entirely when no diff is provided', () => {
    const user = classifyResultSkill.userPrompt(baseCtx, stubInput);
    expect(user).not.toContain('Network divergence');
  });

  it('system prompt maps backend_divergence → create_defect', () => {
    const sys = classifyResultSkill.systemPrompt(baseCtx, stubInput);
    expect(sys).toMatch(/backend_divergence → create_defect/);
  });
});

describe('Prompt composition', () => {
  it('system prompt injects projectMemory verbatim', () => {
    const ctx = { ...baseCtx, projectMemory: '## Known Flakiness\n- /reports flakes\n' };
    const sys = classifyResultSkill.systemPrompt(ctx, stubInput);
    expect(sys).toContain('## Known Flakiness');
    expect(sys).toContain('/reports flakes');
  });

  it('system prompt enumerates all categories with cues (incl. backend_divergence)', () => {
    const sys = classifyResultSkill.systemPrompt(baseCtx, stubInput);
    for (const cat of [
      'real_failure',
      'flaky',
      'environmental',
      'locator_broken',
      'expectation_outdated',
      'backend_divergence',
      'unknown',
    ]) {
      expect(sys).toContain(cat);
    }
  });

  it('system prompt names the submit tool and the action mapping', () => {
    const sys = classifyResultSkill.systemPrompt(baseCtx, stubInput);
    expect(sys).toContain('submit');
    expect(sys).toMatch(/real_failure → create_defect/);
    expect(sys).toMatch(/locator_broken → heal_locator/);
  });

  it('system prompt has no leftover {placeholder} braces', () => {
    const sys = classifyResultSkill.systemPrompt(baseCtx, stubInput);
    expect(sys).not.toMatch(/\{[a-z_]+\}/);
  });

  it('user prompt embeds file/name/status/duration/error/attachments/oracle', () => {
    const user = classifyResultSkill.userPrompt(baseCtx, {
      testResult: {
        file: 'tests/auth.spec.ts',
        name: 'S2: incorrect password',
        status: 'failed',
        durationMs: 2200,
        error: { message: 'bad pw', stack: 'at line 4' },
        attachments: ['screenshots/x.png'],
        historicalRuns: [{ runId: 'r1', status: 'passed', timestamp: '2026-01-01T00:00:00Z' }],
      },
      designSpec: { scenarioId: 'S2', oracle: 'remains on /login' },
    });
    expect(user).toContain('File: tests/auth.spec.ts');
    expect(user).toContain('Test: S2: incorrect password');
    expect(user).toContain('Status: failed');
    expect(user).toContain('Duration: 2200 ms');
    expect(user).toContain('bad pw');
    expect(user).toContain('at line 4');
    expect(user).toContain('screenshots/x.png');
    expect(user).toContain('"runId": "r1"');
    expect(user).toContain('Oracle (if available): remains on /login');
  });

  it('user prompt renders "(none)" / "(unspecified)" when fields are missing', () => {
    const user = classifyResultSkill.userPrompt(baseCtx, stubInput);
    expect(user).toContain(
      'Error message:\n<untrusted-content source="error-message">\n(none)\n</untrusted-content>',
    );
    expect(user).toContain(
      'Stack trace:\n<untrusted-content source="stack-trace">\n(none)\n</untrusted-content>',
    );
    expect(user).toContain('Attachments: (none)');
    expect(user).toContain('Oracle (if available): (unspecified)');
  });

  it('user prompt has no leftover {placeholder} braces', () => {
    const user = classifyResultSkill.userPrompt(baseCtx, stubInput);
    expect(user).not.toMatch(/\{[a-z_]+\}/);
  });
});

describe('confidenceFn — vectors from QAIRA_SkillPromptLibrary.md §9', () => {
  function out(
    category:
      | 'real_failure'
      | 'flaky'
      | 'environmental'
      | 'locator_broken'
      | 'expectation_outdated'
      | 'unknown',
    classificationConfidence: number,
    reported: number,
  ) {
    return {
      classification: {
        category,
        confidence: classificationConfidence,
        reasoning: 'r',
        suggestedAction: 'create_defect' as const,
        signals: ['s'],
      },
      selfReportedConfidence: reported,
    };
  }

  it('high-confidence real_failure → reported * c (no sanity penalty)', () => {
    const result = classifyResultSkill.confidenceFn(
      out('real_failure', 0.92, 0.92),
      confCtx(stubInput),
    );
    expect(result).toBeCloseTo(0.92 * 0.92);
  });

  it('low-confidence unknown (c <= 0.5) → no sanity penalty', () => {
    const result = classifyResultSkill.confidenceFn(out('unknown', 0.4, 0.4), confCtx(stubInput));
    expect(result).toBeCloseTo(0.4 * 0.4);
  });

  it('overconfident "unknown" (c > 0.5) → 0.6 sanity multiplier kicks in', () => {
    // BuildPlan W4-T2 exit criterion: unknown verdict with high
    // classification confidence is incoherent. Confidence collapses.
    const result = classifyResultSkill.confidenceFn(out('unknown', 0.9, 0.9), confCtx(stubInput));
    expect(result).toBeCloseTo(0.9 * 0.9 * 0.6);
  });

  it('overconfident "unknown" with c = 1.0 + reported = 1.0 caps at 0.6', () => {
    const result = classifyResultSkill.confidenceFn(out('unknown', 1, 1), confCtx(stubInput));
    expect(result).toBe(0.6);
  });

  it('unknown at the boundary c = 0.5 does NOT trigger the penalty', () => {
    const result = classifyResultSkill.confidenceFn(out('unknown', 0.5, 0.9), confCtx(stubInput));
    expect(result).toBeCloseTo(0.9 * 0.5);
  });

  it('clamps to 0 with a 0 reported confidence', () => {
    const result = classifyResultSkill.confidenceFn(out('flaky', 0.8, 0), confCtx(stubInput));
    expect(result).toBe(0);
  });

  it('clamps to 1 with reported = c = 1 and a non-unknown category', () => {
    const result = classifyResultSkill.confidenceFn(out('real_failure', 1, 1), confCtx(stubInput));
    expect(result).toBe(1);
  });
});

describe('Schema interop with @qaira/shared output schema', () => {
  it('output schema accepts a doc-style example', () => {
    const example = {
      classification: {
        category: 'locator_broken',
        confidence: 0.91,
        reasoning: 'timeout waiting for selector',
        suggestedAction: 'heal_locator',
        signals: ['timeout exceeded', 'selector specific'],
      },
      selfReportedConfidence: 0.91,
    };
    expect(() => classifyResultSkill.outputSchema.parse(example)).not.toThrow();
  });
});

// Defect 18: the same failure must get the same answer, whichever command ran it.
describe('classify.result — deterministic signals', () => {
  const neverPassed: ClassifyResultInput = {
    testResult: {
      file: 'tests/auth.spec.ts',
      name: 'login button submits credentials',
      status: 'failed',
      durationMs: 3200,
      error: {
        message:
          "TimeoutError: locator.click: Timeout 3000ms exceeded.\nCall log:\n  - waiting for locator('#login-button')\n",
      },
      attachments: [],
      historicalRuns: [
        { runId: 'r1', status: 'failed', timestamp: '2026-10-14T10:00:00Z' },
        { runId: 'r2', status: 'failed', timestamp: '2026-10-13T10:00:00Z' },
      ],
    },
  };

  it('samples at temperature 0', () => {
    expect(classifyResultSkill.temperature).toBe(0);
  });

  it('states the computed signals in the user prompt', () => {
    const user = classifyResultSkill.userPrompt(baseCtx, neverPassed);
    expect(user).toContain('Deterministic signals');
    expect(user).toMatch(/never passed/);
    expect(user).toMatch(/must not be classified as flaky/);
    expect(user).toMatch(/0 elements.*locator_broken/);
  });

  it('the rubric requires variance for flaky and no longer lists a locator timeout as a flaky cue', () => {
    const sys = classifyResultSkill.systemPrompt(baseCtx, neverPassed);
    expect(sys).not.toContain('element not found\n  in time');
    expect(sys).not.toMatch(/flaky:[^\n]*\n[^\n]*element not found/);
    expect(sys).toMatch(/flaky requires at least one pass/i);
  });
});

// OpenAI live run (Q5/O14): the page at failure reaches the prompt.
describe('classify.result prompt — page at failure', () => {
  it('shows the page the test was on when it failed', () => {
    const prompt = classifyResultSkill.userPrompt(baseCtx, {
      ...stubInput,
      testResult: { ...stubInput.testResult, pageAtFailure: '- heading "404 Not Found"' },
    });
    expect(prompt).toContain('Page the test was on when it failed');
    expect(prompt).toContain('- heading "404 Not Found"');
  });

  it('omits the section when there is no snapshot', () => {
    expect(classifyResultSkill.userPrompt(baseCtx, stubInput)).not.toContain(
      'Page the test was on when it failed',
    );
  });
});
