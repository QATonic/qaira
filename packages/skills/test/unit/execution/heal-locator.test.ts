import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  HEAL_LOCATOR_HTML_MAX_CHARS,
  HealLocatorInput,
  healLocatorSkill,
  truncateHtml,
} from '../../../src/execution/heal-locator.js';
import { skills } from '../../../src/index.js';

const baseCtx = {
  workflowId: 'wf-test',
  projectMemory: '',
  prior: {},
  // Only systemPrompt / userPrompt / confidenceFn are exercised here.
  auditLogger: null as never,
  llm: null as never,
};

const stubInput: HealLocatorInput = {
  testFile: 'tests/x.spec.ts',
  failingTest: {
    name: 'S1: a test',
    failingLine: 10,
    locatorExpression: "page.getByTestId('foo')",
    errorMessage: 'locator resolved to 0 elements',
  },
  pageSnapshot: {
    url: 'https://example.com/foo',
    html: '<button data-testid="bar">x</button>',
  },
  locatorPreference: ['data-testid', 'role', 'text'],
};

describe('healLocatorSkill — metadata', () => {
  it('matches QAIRA_SkillPromptLibrary.md §10', () => {
    expect(healLocatorSkill.id).toBe('heal.locator');
    expect(healLocatorSkill.phase).toBe('EXECUTION');
    expect(healLocatorSkill.modelTier).toBe(2);
    // MCP playwright tools land in W8-T1; v0.1 pre-captures the snapshot.
    expect(healLocatorSkill.allowedTools).toEqual([]);
  });

  it('is registered in the skills map under its id', () => {
    expect(skills['heal.locator']).toBe(healLocatorSkill);
  });
});

describe('HealLocatorInput schema', () => {
  it('accepts a minimal valid input', () => {
    const parsed = HealLocatorInput.parse({
      testFile: 't.ts',
      failingTest: {
        name: 'S1',
        failingLine: 1,
        locatorExpression: "page.getByTestId('x')",
        errorMessage: 'boom',
      },
      pageSnapshot: { url: 'https://x.test/' },
      locatorPreference: ['data-testid'],
    });
    expect(parsed.testFile).toBe('t.ts');
    expect(parsed.pageSnapshot.html).toBeUndefined();
    expect(parsed.pageSnapshot.accessibilityTree).toBeUndefined();
  });

  it('preserves optional html / accessibilityTree / screenshot fields', () => {
    const parsed = HealLocatorInput.parse({
      testFile: 't.ts',
      failingTest: {
        name: 'S1',
        failingLine: 1,
        locatorExpression: 'x',
        errorMessage: 'y',
      },
      pageSnapshot: {
        url: 'https://x.test/',
        html: '<div></div>',
        accessibilityTree: { role: 'main' },
        screenshot: 'data:image/png;base64,iVBORw0KGgo=',
      },
      locatorPreference: ['data-testid'],
    });
    expect(parsed.pageSnapshot.html).toBe('<div></div>');
    expect(parsed.pageSnapshot.accessibilityTree).toEqual({ role: 'main' });
    expect(parsed.pageSnapshot.screenshot).toMatch(/^data:image/);
  });

  it('rejects a non-numeric failingLine', () => {
    expect(() =>
      HealLocatorInput.parse({
        testFile: 't.ts',
        failingTest: {
          name: 'S1',
          failingLine: '1' as unknown as number,
          locatorExpression: 'x',
          errorMessage: 'y',
        },
        pageSnapshot: { url: 'https://x.test/' },
        locatorPreference: ['data-testid'],
      }),
    ).toThrow();
  });

  it('the local HealLocatorInput is a Zod object', () => {
    expect(HealLocatorInput).toBeInstanceOf(z.ZodObject);
  });
});

// ── truncateHtml ─────────────────────────────────────────────────────

describe('truncateHtml', () => {
  it('returns input unchanged when shorter than the budget', () => {
    expect(truncateHtml('<small/>')).toBe('<small/>');
  });

  it('truncates oversized HTML to the configured budget + sentinel', () => {
    const big = '<div>'.repeat(20_000); // ≈ 100KB
    const out = truncateHtml(big);
    expect(out.length).toBeLessThan(big.length);
    // sentinel suffix tells the LLM the input is incomplete.
    expect(out).toMatch(/<!-- truncated -->$/);
    // Body retains the budget worth of original HTML.
    expect(out.startsWith(big.slice(0, HEAL_LOCATOR_HTML_MAX_CHARS))).toBe(true);
  });

  it('honours a custom max-chars argument', () => {
    expect(truncateHtml('aaaaaaaaaa', 4)).toBe('aaaa\n<!-- truncated -->');
  });

  it('default budget is 50_000 chars (BuildPlan W5-T1: ≤ 50KB)', () => {
    expect(HEAL_LOCATOR_HTML_MAX_CHARS).toBe(50_000);
  });
});

// ── Prompt composition ──────────────────────────────────────────────

describe('Prompt composition', () => {
  it('system prompt enumerates the diagnostic checklist + confidence bands', () => {
    const sys = healLocatorSkill.systemPrompt(baseCtx, stubInput);
    expect(sys).toMatch(/Did the testid change/);
    expect(sys).toMatch(/Was the structure rearranged/);
    expect(sys).toMatch(/Is the locator right but timing/);
    expect(sys).toMatch(/Are multiple matches now/);
    expect(sys).toMatch(/no_fix_found/);
    expect(sys).toMatch(/auto_apply: only if confidence > 0.85/);
    expect(sys).toMatch(/do_not_apply: confidence < 0.6/);
  });

  it('system prompt renders the locatorPreference list', () => {
    const sys = healLocatorSkill.systemPrompt(baseCtx, {
      ...stubInput,
      locatorPreference: ['role', 'data-testid', 'text'],
    });
    expect(sys).toContain('role, data-testid, text');
  });

  it('system prompt names the submit tool', () => {
    expect(healLocatorSkill.systemPrompt(baseCtx, stubInput)).toContain('submit');
  });

  it('system prompt has no leftover {placeholder} braces', () => {
    const sys = healLocatorSkill.systemPrompt(baseCtx, stubInput);
    expect(sys).not.toMatch(/\{[a-z_]+\}/);
  });

  it('user prompt embeds testFile / failing test / locator / error / url', () => {
    const user = healLocatorSkill.userPrompt(baseCtx, stubInput);
    expect(user).toContain('Test file: tests/x.spec.ts');
    expect(user).toContain('Failing test: S1: a test');
    expect(user).toContain("page.getByTestId('foo')");
    expect(user).toContain('locator resolved to 0 elements');
    expect(user).toContain('Captured page URL: https://example.com/foo');
  });

  it('user prompt fences the HTML snapshot as untrusted page content', () => {
    const user = healLocatorSkill.userPrompt(baseCtx, stubInput);
    expect(user).toMatch(
      /<untrusted-content source="page-html">\n[\s\S]*data-testid="bar"[\s\S]*<\/untrusted-content>/,
    );
  });

  it('user prompt truncates HTML > 50KB before fencing it', () => {
    const big = '<div></div>'.repeat(10_000); // ≈ 110KB
    const user = healLocatorSkill.userPrompt(baseCtx, {
      ...stubInput,
      pageSnapshot: { ...stubInput.pageSnapshot, html: big },
    });
    expect(user).toContain('<!-- truncated -->');
    // The pre-fence prefix + truncated body + closing fence is bounded.
    expect(user.length).toBeLessThan(HEAL_LOCATOR_HTML_MAX_CHARS + 2000);
  });

  it('user prompt renders the (no HTML captured) fallback when html is missing', () => {
    const user = healLocatorSkill.userPrompt(baseCtx, {
      ...stubInput,
      pageSnapshot: { url: 'https://example.com/foo' },
    });
    expect(user).toContain('(no HTML captured)');
  });

  it('user prompt JSON-encodes the accessibility tree', () => {
    const user = healLocatorSkill.userPrompt(baseCtx, {
      ...stubInput,
      pageSnapshot: {
        ...stubInput.pageSnapshot,
        accessibilityTree: { role: 'button', name: 'Submit' },
      },
    });
    expect(user).toContain('"role": "button"');
    expect(user).toContain('"name": "Submit"');
  });

  it('user prompt renders the (no accessibility tree captured) fallback when missing', () => {
    const user = healLocatorSkill.userPrompt(baseCtx, stubInput);
    expect(user).toContain('(no accessibility tree captured)');
  });

  it('user prompt has no leftover {placeholder} braces', () => {
    const user = healLocatorSkill.userPrompt(baseCtx, stubInput);
    expect(user).not.toMatch(/\{[a-z_]+\}/);
  });
});

// ── Confidence vectors per the doc ──────────────────────────────────

describe('confidenceFn — vectors from QAIRA_SkillPromptLibrary.md §10', () => {
  function out(
    fixKind:
      | 'selector_updated'
      | 'alternative_strategy'
      | 'wait_added'
      | 'structure_changed'
      | 'no_fix_found',
    fixConfidence: number,
    reported: number,
    applyRecommendation: 'auto_apply' | 'human_review' | 'do_not_apply' = 'human_review',
  ) {
    return {
      fix: {
        oldLocator: 'old',
        newLocator: 'new',
        fixKind,
        confidence: fixConfidence,
        reasoning: 'r',
        candidatesConsidered: [],
      },
      patchPreview: '',
      applyRecommendation,
      selfReportedConfidence: reported,
    };
  }

  function ctx() {
    return {
      input: stubInput,
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    };
  }

  it('high-confidence selector_updated → reported * fixConf (no sanity)', () => {
    const r = healLocatorSkill.confidenceFn(
      out('selector_updated', 0.94, 0.94, 'auto_apply'),
      ctx(),
    );
    expect(r).toBeCloseTo(0.94 * 0.94);
  });

  it('alternative_strategy with mid-confidence → reported * fixConf (no sanity)', () => {
    const r = healLocatorSkill.confidenceFn(
      out('alternative_strategy', 0.82, 0.82, 'human_review'),
      ctx(),
    );
    expect(r).toBeCloseTo(0.82 * 0.82);
  });

  it('low-confidence no_fix_found (both <= 0.5) → no sanity penalty', () => {
    const r = healLocatorSkill.confidenceFn(out('no_fix_found', 0.4, 0.4, 'do_not_apply'), ctx());
    expect(r).toBeCloseTo(0.4 * 0.4);
  });

  it('overconfident no_fix_found (reported > 0.5) triggers 0.5 sanity penalty', () => {
    // BuildPlan W5-T1 exit criterion: a "no fix found" verdict that
    // claims high confidence is incoherent. Confidence collapses.
    const r = healLocatorSkill.confidenceFn(out('no_fix_found', 0.4, 0.9, 'do_not_apply'), ctx());
    expect(r).toBeCloseTo(0.9 * 0.4 * 0.5);
  });

  it('overconfident no_fix_found (fixConf > 0.5) triggers 0.5 sanity penalty', () => {
    const r = healLocatorSkill.confidenceFn(out('no_fix_found', 0.9, 0.4, 'do_not_apply'), ctx());
    expect(r).toBeCloseTo(0.4 * 0.9 * 0.5);
  });

  it('overconfident no_fix_found with both = 1.0 caps at 0.5', () => {
    const r = healLocatorSkill.confidenceFn(out('no_fix_found', 1, 1, 'do_not_apply'), ctx());
    expect(r).toBe(0.5);
  });

  it('no_fix_found at exact boundary (reported = fixConf = 0.5) → no penalty', () => {
    const r = healLocatorSkill.confidenceFn(out('no_fix_found', 0.5, 0.5, 'do_not_apply'), ctx());
    expect(r).toBeCloseTo(0.5 * 0.5);
  });

  it('clamps to 0 when reported is 0', () => {
    const r = healLocatorSkill.confidenceFn(out('selector_updated', 0.9, 0, 'auto_apply'), ctx());
    expect(r).toBe(0);
  });

  it('clamps to 1 with reported = fixConf = 1 + non-no_fix_found', () => {
    const r = healLocatorSkill.confidenceFn(out('selector_updated', 1, 1, 'auto_apply'), ctx());
    expect(r).toBe(1);
  });
});

describe('Schema interop with @qaira/shared output schema', () => {
  it('output schema accepts a doc-style example', () => {
    const example = {
      fix: {
        oldLocator: "page.getByTestId('a')",
        newLocator: "page.getByTestId('b')",
        fixKind: 'selector_updated',
        confidence: 0.9,
        reasoning: 'r',
        candidatesConsidered: [],
      },
      patchPreview: 'diff',
      applyRecommendation: 'auto_apply',
      selfReportedConfidence: 0.9,
    };
    expect(() => healLocatorSkill.outputSchema.parse(example)).not.toThrow();
  });
});

// Live test H4: the model never saw the source, so `oldLocator` was a guess
// that failed to match a page object, and one proposal was a waitForSelector
// call rather than a locator.
describe('healLocatorSkill — source files and locator-only proposals', () => {
  const sourceFiles = [
    { path: 'tests/login.spec.ts', contents: 'await login.submit.click();' },
    {
      path: 'tests/pages/LoginPage.po.ts',
      contents: "this.submit = page.getByTestId('login-btn');",
    },
  ];

  it('shows the spec and its page objects, and asks for oldLocator verbatim', () => {
    const input = HealLocatorInput.parse({ ...stubInput, sourceFiles });
    const prompt = healLocatorSkill.userPrompt(baseCtx, input);
    expect(prompt).toContain('--- tests/pages/LoginPage.po.ts');
    expect(prompt).toContain("this.submit = page.getByTestId('login-btn');");
    const system = healLocatorSkill.systemPrompt(baseCtx, input);
    expect(system).toMatch(/oldLocator.*EXACTLY/s);
    expect(system).toMatch(/never .*waitForSelector/is);
  });

  it('omits the section when no source was read', () => {
    expect(healLocatorSkill.userPrompt(baseCtx, stubInput)).not.toContain('Source files');
  });

  it('a "selector" fix that is not a locator gets low confidence', () => {
    const output = {
      diagnosis: 'd',
      fix: {
        oldLocator: "page.getByTestId('foo')",
        newLocator: "page.waitForSelector('[data-testid=bar]')",
        fixKind: 'selector_updated',
        confidence: 0.95,
        reasoning: 'r',
      },
      applyRecommendation: 'auto_apply',
      selfReportedConfidence: 0.95,
    };
    const c = healLocatorSkill.confidenceFn(output as never, { input: stubInput } as never);
    expect(c).toBeLessThan(0.5);
  });
});

describe('normalizeOutput — page-object patches (live finding Q2)', () => {
  const po = [
    'export class LoginPage {',
    '  constructor(private readonly page: Page) {',
    "    this.submit = this.page.getByTestId('login-btn');",
    '  }',
    '}',
  ].join('\n');
  function proposal(oldLocator: string, newLocator: string) {
    return {
      fix: {
        oldLocator,
        newLocator,
        fixKind: 'selector_updated' as const,
        confidence: 0.9,
        reasoning: 'r',
        candidatesConsidered: [],
      },
      patchPreview: '',
      applyRecommendation: 'human_review' as const,
      selfReportedConfidence: 0.9,
    };
  }
  const input = {
    ...stubInput,
    sourceFiles: [{ path: 'pages/LoginPage.po.ts', contents: po }],
  };

  it('narrows a whole assignment to the locator call', () => {
    const out = healLocatorSkill.normalizeOutput!(
      proposal(
        "this.submit = this.page.getByTestId('login-btn');",
        "this.submit = this.page.getByTestId('login-button');",
      ),
      input,
    );
    expect(out.fix.oldLocator).toBe("this.page.getByTestId('login-btn')");
    expect(out.fix.newLocator).toBe("this.page.getByTestId('login-button')");
  });

  it('keeps the original text when the narrowed locator is not unique in its file', () => {
    const twice = `${po}\n// this.page.getByTestId('login-btn') is also mentioned here`;
    const original = proposal(
      "this.submit = this.page.getByTestId('login-btn');",
      "this.submit = this.page.getByTestId('login-button');",
    );
    const out = healLocatorSkill.normalizeOutput!(original, {
      ...stubInput,
      sourceFiles: [{ path: 'pages/LoginPage.po.ts', contents: twice }],
    });
    expect(out).toBe(original);
  });

  it('never auto-applies a wait_added proposal (live finding O7)', () => {
    expect(healLocatorSkill.systemPrompt(baseCtx as never, stubInput)).not.toMatch(
      /auto_apply: only if confidence > 0\.85 AND fixKind is "selector_updated" or "wait_added"/u,
    );
  });
});

// OpenAI live run (O11): heal saw only app.baseUrl's page, which may be the
// login screen in front of the failing page.
describe('heal.locator prompt — page at failure', () => {
  it('shows the failure page and labels the capture as the captured page', () => {
    const prompt = healLocatorSkill.userPrompt(baseCtx as never, {
      ...stubInput,
      pageAtFailure: '- button "Log in"',
    });
    expect(prompt).toContain('Captured page URL: https://example.com/foo');
    expect(prompt).toContain('base the fix on this one');
    expect(prompt).toContain('- button "Log in"');
  });
});
