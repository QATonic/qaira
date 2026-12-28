import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  HEADER_PLACEHOLDERS,
  WRITE_WEB_HTML_MAX_CHARS,
  WriteWebInput,
  detectDisallowedImports,
  injectGeneratedFileHeader,
  scanGeneratedTests,
  writeWebSkill,
} from '../../../src/writing/web.js';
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

function baseScenario(id: string, testType: 'happy_path' | 'negative' = 'happy_path') {
  return {
    id,
    name: `${id}: scenario`,
    requirementIds: ['R1'],
    preconditions: [],
    steps: ['step'],
    oracle: 'observable outcome',
    dataNeeds: [],
    priority: 'P1' as const,
    riskLevel: 'MEDIUM' as const,
    testType,
    automationSuitability: 0.8,
    designTechnique: 'equivalence_partitioning' as const,
  };
}

const stubInput: WriteWebInput = {
  designSpec: {
    featureName: 'feat',
    suiteName: 'suite/feat',
    scenarios: [baseScenario('S1')],
    coverageNotes: {
      requirementCoverage: [{ requirementId: 'R1', scenarioIds: ['S1'] }],
      gapsIdentified: [],
      designTechniquesUsed: ['equivalence_partitioning'],
    },
  },
  appContext: {
    locatorPreference: ['data-testid', 'role', 'text'],
    knownSelectors: [],
    pomMode: 'auto',
    framework: 'playwright',
  },
  testDir: 'tests',
};

describe('writeWebSkill — metadata', () => {
  it('matches QAIRA_SkillPromptLibrary.md §6', () => {
    expect(writeWebSkill.id).toBe('write.web');
    expect(writeWebSkill.phase).toBe('WRITING');
    expect(writeWebSkill.modelTier).toBe(2);
    expect(writeWebSkill.allowedTools).toEqual([]);
  });

  it('is registered in the skills map under its id', () => {
    expect(skills['write.web']).toBe(writeWebSkill);
  });
});

describe('WriteWebInput schema', () => {
  it('accepts a minimal valid input and applies appContext defaults', () => {
    const parsed = WriteWebInput.parse({
      designSpec: stubInput.designSpec,
      appContext: { framework: 'playwright' },
    });
    expect(parsed.appContext.locatorPreference).toEqual(['data-testid', 'role', 'text']);
    expect(parsed.appContext.knownSelectors).toEqual([]);
    expect(parsed.appContext.pomMode).toBe('auto');
    expect(parsed.appContext.testIdAttribute).toBe('data-testid');
    expect(parsed.testDir).toBe('tests');
  });

  it('rejects an unknown framework', () => {
    expect(() =>
      WriteWebInput.parse({
        designSpec: stubInput.designSpec,
        appContext: { framework: 'cypress' },
      }),
    ).toThrow();
  });

  it('rejects an unknown pomMode', () => {
    expect(() =>
      WriteWebInput.parse({
        designSpec: stubInput.designSpec,
        appContext: { framework: 'playwright', pomMode: 'always' },
      }),
    ).toThrow();
  });

  it('rejects a designSpec with zero scenarios', () => {
    expect(() =>
      WriteWebInput.parse({
        designSpec: { ...stubInput.designSpec, scenarios: [] },
        appContext: { framework: 'playwright' },
      }),
    ).toThrow();
  });

  it('the local WriteWebInput is a Zod object', () => {
    expect(WriteWebInput).toBeInstanceOf(z.ZodObject);
  });
});

describe('Prompt composition', () => {
  it('system prompt injects projectMemory verbatim', () => {
    const ctx = { ...baseCtx, projectMemory: '## Test Conventions\n- prefer testIds\n' };
    const sys = writeWebSkill.systemPrompt(ctx, stubInput);
    expect(sys).toContain('## Test Conventions');
    expect(sys).toContain('prefer testIds');
  });

  it('system prompt renders locator preference and "(none)" knownSelectors', () => {
    const sys = writeWebSkill.systemPrompt(baseCtx, stubInput);
    expect(sys).toContain('Locator preference order: data-testid, role, text');
    expect(sys).toContain('Known selectors (use these where applicable): (none)');
  });

  it('system prompt renders knownSelectors verbatim when present', () => {
    const sys = writeWebSkill.systemPrompt(baseCtx, {
      ...stubInput,
      appContext: {
        ...stubInput.appContext,
        knownSelectors: ['[data-testid="x"]', '[data-testid="y"]'],
      },
    });
    expect(sys).toContain('[data-testid="x"], [data-testid="y"]');
  });

  it('system prompt embeds the literal placeholder tokens for runtime substitution', () => {
    const sys = writeWebSkill.systemPrompt(baseCtx, stubInput);
    expect(sys).toContain(HEADER_PLACEHOLDERS.workflowId);
    expect(sys).toContain(HEADER_PLACEHOLDERS.version);
    expect(sys).toContain(HEADER_PLACEHOLDERS.generatedAt);
    expect(sys).toContain(HEADER_PLACEHOLDERS.designSpecPath);
  });

  it('omits the testIdAttribute instruction for the default data-testid', () => {
    const sys = writeWebSkill.systemPrompt(baseCtx, stubInput);
    expect(sys).not.toContain('TEST-ID ATTRIBUTE');
    expect(sys).not.toContain('test.use({ testIdAttribute');
  });

  it('instructs test.use({ testIdAttribute }) when the app uses a non-default attribute', () => {
    const sys = writeWebSkill.systemPrompt(baseCtx, {
      ...stubInput,
      appContext: { ...stubInput.appContext, testIdAttribute: 'data-test' },
    });
    expect(sys).toContain('TEST-ID ATTRIBUTE');
    expect(sys).toContain("test.use({ testIdAttribute: 'data-test' });");
    expect(sys).toMatch(/NOT Playwright's default `data-testid`/);
  });

  it('says nothing about project fixtures when none are configured', () => {
    expect(writeWebSkill.systemPrompt(baseCtx, stubInput)).not.toContain('PROJECT FIXTURES');
  });

  it('tells the writer to import the project fixtures module and lists its fixtures', () => {
    const sys = writeWebSkill.systemPrompt(baseCtx, {
      ...stubInput,
      appContext: {
        ...stubInput.appContext,
        projectFixtures: {
          module: 'tests/fixtures.ts',
          fixtures: [{ name: 'loggedInPage', type: 'Page' }],
          exportsExpect: true,
        },
      },
    });
    expect(sys).toContain('PROJECT FIXTURES');
    expect(sys).toContain("`import { test, expect } from '../fixtures';`");
    expect(sys).toContain('- `loggedInPage`: Page');
    expect(sys).toMatch(/never from `@playwright\/test`/);
  });

  it('imports expect from Playwright when the fixtures module does not export it', () => {
    const sys = writeWebSkill.systemPrompt(baseCtx, {
      ...stubInput,
      appContext: {
        ...stubInput.appContext,
        projectFixtures: { module: 'fixtures/index.ts', fixtures: [], exportsExpect: false },
      },
    });
    expect(sys).toContain("`import { test } from '../../fixtures/index';`");
    expect(sys).toContain("`import { expect } from '@playwright/test';`");
  });

  it('says nothing about project helpers when none are configured', () => {
    expect(writeWebSkill.systemPrompt(baseCtx, stubInput)).not.toContain('PROJECT HELPERS');
  });

  it('lists the project helper modules, their exports and how to import them', () => {
    const sys = writeWebSkill.systemPrompt(baseCtx, {
      ...stubInput,
      appContext: {
        ...stubInput.appContext,
        projectHelpers: [
          {
            module: 'tests/pages/login-page.ts',
            exports: ['class LoginPage(page: Page) { signIn(user: string): Promise<void> }'],
          },
          { module: 'support/data.ts', exports: [] },
        ],
      },
    });
    expect(sys).toContain('PROJECT HELPERS');
    expect(sys).toContain("imports `tests/pages/login-page.ts` from `'../pages/login-page'`");
    expect(sys).toContain(
      '  `tests/pages/login-page.ts`:\n    - class LoginPage(page: Page) { signIn(user: string): Promise<void> }',
    );
    expect(sys).toContain('  `support/data.ts`:\n    (no runtime exports)');
    expect(sys).toMatch(/exception to the imports policy/);
  });

  it('system prompt names the submit tool and forbids inventing scenarios', () => {
    const sys = writeWebSkill.systemPrompt(baseCtx, stubInput);
    expect(sys).toContain('submit');
    expect(sys).toMatch(/do NOT design new tests/i);
    expect(sys).toMatch(/do NOT add scenarios beyond what's in the\s+DesignSpec/);
    expect(sys).toMatch(/do NOT skip scenarios/);
  });

  it('system prompt forbids hardcoded PII and mandates @qaira.test emails', () => {
    const sys = writeWebSkill.systemPrompt(baseCtx, stubInput);
    expect(sys).toMatch(/Do NOT hardcode\s+PII/);
    expect(sys).toContain('@qaira.test');
  });

  it('system prompt has no leftover {placeholder} braces', () => {
    const sys = writeWebSkill.systemPrompt(baseCtx, stubInput);
    // Allow `{...}` snippets inside text but no Mustache-like substitutions.
    expect(sys).not.toMatch(/\{[a-z_]+\}/);
  });

  it('user prompt embeds designSpec, baseUrl, testDir, pomMode', () => {
    const user = writeWebSkill.userPrompt(baseCtx, {
      ...stubInput,
      appContext: { ...stubInput.appContext, baseUrl: 'https://app.example.com', pomMode: 'on' },
      testDir: 'e2e',
    });
    expect(user).toContain('"featureName": "feat"');
    expect(user).toContain('App base URL: https://app.example.com');
    expect(user).toContain('Test directory: e2e');
    expect(user).toContain('Page Object Model mode: on');
  });

  it('user prompt renders "(unspecified)" baseUrl when omitted', () => {
    const user = writeWebSkill.userPrompt(baseCtx, stubInput);
    expect(user).toContain('App base URL: (unspecified)');
  });

  it('user prompt has no leftover {placeholder} braces', () => {
    const user = writeWebSkill.userPrompt(baseCtx, stubInput);
    expect(user).not.toMatch(/\{[a-z_]+\}/);
  });
});

// ── injectGeneratedFileHeader ──────────────────────────────────────────

describe('injectGeneratedFileHeader', () => {
  const sample =
    `// Generated by Qaira v${HEADER_PLACEHOLDERS.version} (workflow: ${HEADER_PLACEHOLDERS.workflowId})\n` +
    `// Generated at: ${HEADER_PLACEHOLDERS.generatedAt}\n` +
    `// DesignSpec: .qaira/specs/${HEADER_PLACEHOLDERS.designSpecPath}/DesignSpec.json\n` +
    `// Edit freely\n\n` +
    `import { test } from '@playwright/test';\ntest('S1', async () => {});\n`;

  it('replaces all three placeholder tokens', () => {
    const out = injectGeneratedFileHeader(sample, '01HZZZZ', '2026-05-06T12:00:00Z', '0.5.2');
    expect(out).toContain('Generated by Qaira v0.5.2');
    expect(out).toContain('workflow: 01HZZZZ');
    expect(out).toContain('Generated at: 2026-05-06T12:00:00Z');
    expect(out).toContain('.qaira/specs/01HZZZZ/DesignSpec.json');
    expect(out).not.toContain(HEADER_PLACEHOLDERS.workflowId);
    expect(out).not.toContain(HEADER_PLACEHOLDERS.generatedAt);
    expect(out).not.toContain(HEADER_PLACEHOLDERS.designSpecPath);
  });

  it('replaces every occurrence (multiple placeholders in one file)', () => {
    const doubled = sample + `// duplicate ref: ${HEADER_PLACEHOLDERS.workflowId}\n`;
    const out = injectGeneratedFileHeader(doubled, 'WID', '2026-05-06T12:00:00Z', '0.5.2');
    const wfMatches = out.match(/WID/g) ?? [];
    expect(wfMatches.length).toBe(3); // header + designSpecPath + duplicate
  });

  it('is idempotent on already-injected files', () => {
    const once = injectGeneratedFileHeader(sample, 'WID-1', '2026-05-06T12:00:00Z', '0.5.2');
    const twice = injectGeneratedFileHeader(once, 'WID-2', '2026-05-06T13:00:00Z', '9.9.9');
    // No placeholders left after first call → second call is a no-op.
    expect(twice).toBe(once);
  });

  it('does not modify content unrelated to placeholders', () => {
    const out = injectGeneratedFileHeader(sample, 'WID', '2026-05-06T12:00:00Z', '0.5.2');
    expect(out).toContain("test('S1', async () => {});");
    expect(out).toContain("import { test } from '@playwright/test';");
  });
});

// ── Confidence vectors per the doc ────────────────────────────────────

function makeCtx(input: WriteWebInput) {
  return {
    input,
    modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
  };
}

function makeFile(scenarioIds: string[]) {
  // Realistic spec contents: an assertion plus a header comment echoing
  // each scenario id, so the artifact-scan factors (assertionsPresent,
  // idsInContents) are satisfied and these vectors isolate the COVERAGE
  // formula they're meant to test. A file with no expect() / no id text
  // is exercised separately by the artifact-scan tests below.
  const idComments = scenarioIds.map((id) => `// covers ${id}`).join('\n');
  return {
    path: 'tests/x.spec.ts',
    contents: `${idComments}\ntest('t', async ({ page }) => {\n  await expect(page).toHaveTitle(/x/);\n});`,
    kind: 'spec' as const,
    scenarioIds,
  };
}

describe('confidenceFn — vectors from QAIRA_SkillPromptLibrary.md §6', () => {
  it('full coverage → reported confidence unchanged', () => {
    const input: WriteWebInput = {
      ...stubInput,
      designSpec: {
        ...stubInput.designSpec,
        scenarios: [baseScenario('S1'), baseScenario('S2', 'negative')],
      },
    };
    const out = {
      files: [makeFile(['S1', 'S2'])],
      importsRequired: ['@playwright/test'],
      qairaMdSuggestions: [],
      selfReportedConfidence: 0.9,
      reasoning: 'r',
    };
    expect(writeWebSkill.confidenceFn(out, makeCtx(input))).toBeCloseTo(0.9);
  });

  it('any silent drop applies the 0.6 floor (1 of 2 implemented → 0.6 * reported)', () => {
    const input: WriteWebInput = {
      ...stubInput,
      designSpec: {
        ...stubInput.designSpec,
        scenarios: [baseScenario('S1'), baseScenario('S2', 'negative')],
      },
    };
    const out = {
      files: [makeFile(['S1'])],
      importsRequired: [],
      qairaMdSuggestions: [],
      selfReportedConfidence: 1,
      reasoning: 'r',
    };
    expect(writeWebSkill.confidenceFn(out, makeCtx(input))).toBeCloseTo(0.6);
  });

  it('multiple files combined cover all scenarios → no penalty', () => {
    const input: WriteWebInput = {
      ...stubInput,
      designSpec: {
        ...stubInput.designSpec,
        scenarios: [baseScenario('S1'), baseScenario('S2', 'negative'), baseScenario('S3')],
      },
    };
    const out = {
      files: [makeFile(['S1', 'S2']), makeFile(['S3'])],
      importsRequired: [],
      qairaMdSuggestions: [],
      selfReportedConfidence: 0.95,
      reasoning: 'r',
    };
    expect(writeWebSkill.confidenceFn(out, makeCtx(input))).toBeCloseTo(0.95);
  });

  it('coverage is 1 when designSpec has zero scenarios (vacuous)', () => {
    // Note: WriteWebInput schema requires scenarios.min(1); this tests
    // the confidence function in isolation against the docstring formula.
    const input: WriteWebInput = {
      ...stubInput,
      designSpec: { ...stubInput.designSpec, scenarios: [] },
    };
    const out = {
      files: [makeFile([])],
      importsRequired: [],
      qairaMdSuggestions: [],
      selfReportedConfidence: 0.8,
      reasoning: 'r',
    };
    expect(writeWebSkill.confidenceFn(out, makeCtx(input))).toBeCloseTo(0.8);
  });

  it('clamps to 1 when reported is 1 with full coverage', () => {
    const input: WriteWebInput = {
      ...stubInput,
      designSpec: { ...stubInput.designSpec, scenarios: [baseScenario('S1')] },
    };
    const out = {
      files: [makeFile(['S1'])],
      importsRequired: [],
      qairaMdSuggestions: [],
      selfReportedConfidence: 1,
      reasoning: 'r',
    };
    expect(writeWebSkill.confidenceFn(out, makeCtx(input))).toBe(1);
  });

  it('extra scenarioIds in files (writer invented) do not boost confidence', () => {
    const input: WriteWebInput = {
      ...stubInput,
      designSpec: { ...stubInput.designSpec, scenarios: [baseScenario('S1')] },
    };
    const out = {
      files: [makeFile(['S1', 'S99-invented'])],
      importsRequired: [],
      qairaMdSuggestions: [],
      selfReportedConfidence: 0.9,
      reasoning: 'r',
    };
    // S1 is covered → coverage = 1; S99 is irrelevant to the formula.
    expect(writeWebSkill.confidenceFn(out, makeCtx(input))).toBeCloseTo(0.9);
  });

  it('penalises a spec file with NO assertion (artifact scan, not metadata)', () => {
    const input: WriteWebInput = {
      ...stubInput,
      designSpec: { ...stubInput.designSpec, scenarios: [baseScenario('S1')] },
    };
    const out = {
      files: [
        {
          path: 'tests/x.spec.ts',
          // claims S1, but the body has NO expect() at all.
          contents: "// covers S1\ntest('t', async () => { await page.click('x'); });",
          kind: 'spec' as const,
          scenarioIds: ['S1'],
        },
      ],
      importsRequired: [],
      qairaMdSuggestions: [],
      selfReportedConfidence: 0.9,
      reasoning: 'r',
    };
    // assertionsPresent = 0.6 → 0.9 * 0.6 = 0.54
    expect(writeWebSkill.confidenceFn(out, makeCtx(input))).toBeCloseTo(0.9 * 0.6);
  });

  it('penalises a claimed scenario id that never appears in the generated code', () => {
    const input: WriteWebInput = {
      ...stubInput,
      designSpec: { ...stubInput.designSpec, scenarios: [baseScenario('S1')] },
    };
    const out = {
      files: [
        {
          path: 'tests/x.spec.ts',
          // claims S1 in metadata but the text never mentions it.
          contents: "test('t', async ({ page }) => { await expect(page).toHaveTitle(/x/); });",
          kind: 'spec' as const,
          scenarioIds: ['S1'],
        },
      ],
      importsRequired: [],
      qairaMdSuggestions: [],
      selfReportedConfidence: 0.9,
      reasoning: 'r',
    };
    // idsInContents = 0.7 → 0.9 * 0.7 = 0.63
    expect(writeWebSkill.confidenceFn(out, makeCtx(input))).toBeCloseTo(0.9 * 0.7);
  });
});

describe('0.5 DOM grounding — prompt + confidence', () => {
  const snapshot = {
    url: 'https://shop.test',
    html: '<button data-testid="add-to-cart">Add</button>',
    accessibilityTree: {
      role: 'WebArea',
      name: 'Shop',
      children: [{ role: 'button', name: 'Add to cart' }],
    },
  };

  function groundedInput(): WriteWebInput {
    return {
      ...stubInput,
      designSpec: { ...stubInput.designSpec, scenarios: [baseScenario('S1')] },
      appContext: { ...stubInput.appContext, pageSnapshot: snapshot },
    };
  }

  it('omits the REAL PAGE ELEMENTS block when no snapshot is present', () => {
    const sys = writeWebSkill.systemPrompt(baseCtx, stubInput);
    expect(sys).not.toContain('REAL PAGE ELEMENTS');
  });

  it('includes the grounding block + the captured HTML when a snapshot is present', () => {
    const sys = writeWebSkill.systemPrompt(baseCtx, groundedInput());
    expect(sys).toContain('REAL PAGE ELEMENTS');
    expect(sys).toContain('shop.test');
    expect(sys).toContain('add-to-cart');
    // Explicitly steers away from .nth() — the failure mode we're fixing.
    expect(sys).toContain('.nth');
  });

  it('does not dent confidence when grounded locators all resolve cleanly', () => {
    const out = {
      files: [
        {
          path: 'tests/x.spec.ts',
          contents:
            "// covers S1\ntest('t', async ({ page }) => { await expect(page.getByTestId('add-to-cart')).toBeVisible(); });",
          kind: 'spec' as const,
          scenarioIds: ['S1'],
        },
      ],
      importsRequired: [],
      qairaMdSuggestions: [],
      selfReportedConfidence: 0.9,
      reasoning: 'r',
    };
    expect(writeWebSkill.confidenceFn(out, makeCtx(groundedInput()))).toBeCloseTo(0.9);
  });

  it('dents confidence when a grounded locator does not match the captured page', () => {
    const out = {
      files: [
        {
          path: 'tests/x.spec.ts',
          // getByTestId('buy-now') is NOT in the snapshot → one bad / one checked.
          contents:
            "// covers S1\ntest('t', async ({ page }) => { await expect(page.getByTestId('buy-now')).toBeVisible(); });",
          kind: 'spec' as const,
          scenarioIds: ['S1'],
        },
      ],
      importsRequired: [],
      qairaMdSuggestions: [],
      selfReportedConfidence: 0.9,
      reasoning: 'r',
    };
    // 1 problem of 1 checked → locatorsVerified = max(0.5, 1 - 1) = 0.5.
    expect(writeWebSkill.confidenceFn(out, makeCtx(groundedInput()))).toBeCloseTo(0.9 * 0.5);
  });
});

describe('scanGeneratedTests (artifact scan)', () => {
  const f = (
    over: Partial<{ path: string; contents: string; kind: string; scenarioIds: string[] }>,
  ) => ({
    path: 'a.spec.ts',
    contents: '',
    kind: 'spec',
    scenarioIds: [],
    ...over,
  });

  it('flags spec files with no expect()', () => {
    const scan = scanGeneratedTests([f({ contents: 'const x = 1;' })], []);
    expect(scan.specFilesWithoutAssertions).toEqual(['a.spec.ts']);
  });

  it('accepts a spec file that has an assertion', () => {
    const scan = scanGeneratedTests([f({ contents: 'await expect(x).toBe(1);' })], []);
    expect(scan.specFilesWithoutAssertions).toEqual([]);
  });

  it('ignores non-spec kinds for the assertion check', () => {
    const scan = scanGeneratedTests([f({ kind: 'fixture', contents: 'no asserts here' })], []);
    expect(scan.specFileCount).toBe(0);
    expect(scan.specFilesWithoutAssertions).toEqual([]);
  });

  it('reports claimed scenario ids absent from all contents', () => {
    const scan = scanGeneratedTests(
      [f({ contents: 'expect(1).toBe(1); // covers S1', scenarioIds: ['S1', 'S2'] })],
      [],
    );
    expect(scan.unreferencedScenarioIds).toEqual(['S2']);
  });
});

describe('detectDisallowedImports (F1 import allow-list)', () => {
  it('returns [] for a spec that imports only @playwright/test', () => {
    expect(detectDisallowedImports(`import { test, expect } from '@playwright/test';`)).toEqual([]);
  });

  it('returns [] for local sibling imports (./SignInPage.po)', () => {
    expect(
      detectDisallowedImports(`
        import { test } from '@playwright/test';
        import { SignInPage } from './sign-in-page.po';
        import { DashboardPage } from '../auth/dashboard-page.po';
      `),
    ).toEqual([]);
  });

  it('detects @faker-js/faker (the live-E2E regression)', () => {
    expect(
      detectDisallowedImports(`
        import { test } from '@playwright/test';
        import { faker } from '@faker-js/faker';
      `),
    ).toEqual(['@faker-js/faker']);
  });

  it('detects zod, dayjs, ajv, and other common LLM-favored imports', () => {
    const out = detectDisallowedImports(`
      import { test } from '@playwright/test';
      import { z } from 'zod';
      import dayjs from 'dayjs';
      import Ajv from 'ajv';
    `);
    expect(out.sort()).toEqual(['ajv', 'dayjs', 'zod']);
  });

  it('skips Node built-ins (node:fs, node:crypto)', () => {
    expect(
      detectDisallowedImports(`
        import { test } from '@playwright/test';
        import { readFileSync } from 'node:fs';
        import { createHash } from 'node:crypto';
      `),
    ).toEqual([]);
  });

  it('allows the broader @playwright/ namespace (e.g. @playwright/experimental-ct-react)', () => {
    expect(
      detectDisallowedImports(`import { test } from '@playwright/experimental-ct-react';`),
    ).toEqual([]);
  });

  it('catches dynamic import() and require() calls too', () => {
    const out = detectDisallowedImports(`
      const faker = await import('@faker-js/faker');
      const dayjs = require('dayjs');
    `);
    expect(out.sort()).toEqual(['@faker-js/faker', 'dayjs']);
  });

  it('de-duplicates when the same package is imported multiple times', () => {
    expect(
      detectDisallowedImports(`
        import { faker } from '@faker-js/faker';
        import { random } from '@faker-js/faker';
      `),
    ).toEqual(['@faker-js/faker']);
  });
});

// F5: project-memory → write.web prompt round-trip.
//
// The runtime's sliceProjectMemory pre-selects the sections write.web
// cares about (Test Conventions, Known Flakiness, Test Data) and
// hands the rendered markdown to the runner as ctx.projectMemory.
// This test feeds the same shape into systemPrompt and asserts the
// LLM-facing prompt text includes the locator-preference hint.
describe('F5 — project memory in write.web system prompt', () => {
  const slicedMemory = `## Test Conventions

- **Test directory:** \`tests/\`
- **Locator preference:** \`data-testid\` > \`role\` > \`text\`
- **Avoid:** CSS class selectors

## Known Flakiness

- _(none yet)_

## Test Data

- **PII rule:** never use real emails — always \`*@qaira.test\``;

  it('renders the data-testid locator preference verbatim into the system prompt', () => {
    const ctx = { ...baseCtx, projectMemory: slicedMemory };
    const sysPrompt = writeWebSkill.systemPrompt(ctx, stubInput);
    expect(sysPrompt).toContain('Locator preference');
    expect(sysPrompt).toContain('data-testid');
    // The injected slice text appears in the "Project context:" block.
    expect(sysPrompt).toMatch(/Project context:[\s\S]*Locator preference/);
  });

  it('renders the Test Data PII rule (so generated tests use @qaira.test emails)', () => {
    const ctx = { ...baseCtx, projectMemory: slicedMemory };
    const sysPrompt = writeWebSkill.systemPrompt(ctx, stubInput);
    expect(sysPrompt).toContain('PII rule');
    expect(sysPrompt).toContain('@qaira.test');
  });

  it('does NOT leak design-only sections (write.web slice excludes Risk Hotspots)', () => {
    // Simulate the runtime correctly slicing down — Risk Hotspots
    // should never reach write.web.
    const ctx = { ...baseCtx, projectMemory: slicedMemory };
    const sysPrompt = writeWebSkill.systemPrompt(ctx, stubInput);
    expect(sysPrompt).not.toContain('Risk Hotspots');
    expect(sysPrompt).not.toContain('Authentication flow');
  });

  it('falls back gracefully when projectMemory is empty (no QAIRA.md)', () => {
    const ctx = { ...baseCtx, projectMemory: '' };
    const sysPrompt = writeWebSkill.systemPrompt(ctx, stubInput);
    // Prompt still renders; just no project-context lines.
    expect(sysPrompt).toContain('You are a Playwright test author');
    expect(sysPrompt).toContain('Locator preference order');
    // Should still mention data-testid (from appContext.locatorPreference)
    // even without QAIRA.md.
    expect(sysPrompt).toContain('data-testid');
  });
});

describe('Schema interop with @qaira/shared output schema', () => {
  it('output schema accepts a doc-style example', () => {
    const example = {
      files: [
        {
          path: 'tests/x.spec.ts',
          contents: "import { test } from '@playwright/test';",
          kind: 'spec',
          scenarioIds: ['S1'],
        },
      ],
      importsRequired: ['@playwright/test'],
      qairaMdSuggestions: [],
      selfReportedConfidence: 0.85,
      reasoning: 'one file',
    };
    expect(() => writeWebSkill.outputSchema.parse(example)).not.toThrow();
  });
});

// Defect 15: assertions follow the scenario's oracle, not the captured page.
describe('write.web prompt — oracle-faithful assertions', () => {
  const grounded: WriteWebInput = {
    ...stubInput,
    appContext: {
      ...stubInput.appContext,
      pageSnapshot: {
        url: 'http://localhost/login',
        html: '<input placeholder="Email"><input placeholder="Password">',
      },
    },
  };

  it('requires assertions to test the oracle even when the page contradicts it', () => {
    const sys = writeWebSkill.systemPrompt(baseCtx, stubInput);
    expect(sys).toMatch(/assert the scenario's oracle/i);
    expect(sys).toMatch(/never weaken an assertion/i);
    expect(sys).toMatch(/qairaMdSuggestions/);
  });

  it('requires real label association, not the computed accessible name', () => {
    const sys = writeWebSkill.systemPrompt(baseCtx, stubInput);
    expect(sys).toMatch(/getByLabel/);
    expect(sys).toMatch(/placeholder/i);
    expect(sys).toMatch(/aria-labelledby/);
  });

  it('limits the captured page to locators, never to expected behaviour', () => {
    const sys = writeWebSkill.systemPrompt(baseCtx, grounded);
    expect(sys).toMatch(/ground truth for locators only/i);
    expect(sys).not.toMatch(
      /overriding any locator hint in the DesignSpec that conflicts\.\n- Generate/,
    );
  });
});

// Defect 16: navigation is relative; Playwright's baseURL supplies the origin.
describe('write.web prompt — relative navigation', () => {
  const withBase: WriteWebInput = {
    ...stubInput,
    appContext: { ...stubInput.appContext, baseUrl: 'http://127.0.0.1:8765' },
  };

  it('tells the model to use relative paths and never hard-code the base URL', () => {
    const sys = writeWebSkill.systemPrompt(baseCtx, withBase);
    expect(sys).toMatch(/relative path/i);
    expect(sys).toMatch(/page\.goto\('\/login'\)/);
    expect(sys).toMatch(/never (hard-code|hardcode)/i);
    const user = writeWebSkill.userPrompt(baseCtx, withBase);
    expect(user).toMatch(/http:\/\/127\.0\.0\.1:8765.*baseURL/s);
  });
});

// Defect 17: grounding covers every page the scenarios reach.
describe('write.web — multi-page grounding', () => {
  const index = {
    url: 'http://127.0.0.1:8765/index.html',
    html: '<button data-testid="login-btn">Log in</button>',
  };
  const dashboard = {
    url: 'http://127.0.0.1:8765/dashboard.html',
    html: '<p data-testid="greeting">Hello, demo</p>',
  };
  const twoPages: WriteWebInput = {
    ...stubInput,
    appContext: { ...stubInput.appContext, pageSnapshot: index, pageSnapshots: [index, dashboard] },
  };

  it('shows every captured page in the prompt', () => {
    const sys = writeWebSkill.systemPrompt(baseCtx, twoPages);
    expect(sys).toContain('http://127.0.0.1:8765/index.html');
    expect(sys).toContain('http://127.0.0.1:8765/dashboard.html');
    expect(sys).toContain('data-testid="greeting"');
  });

  it('keeps the total captured HTML within the single-page budget', () => {
    const big = (url: string) => ({ url, html: 'x'.repeat(WRITE_WEB_HTML_MAX_CHARS) });
    const pages = [big('http://h/a'), big('http://h/b'), big('http://h/c')];
    const sys = writeWebSkill.systemPrompt(baseCtx, {
      ...stubInput,
      appContext: { ...stubInput.appContext, pageSnapshot: pages[0], pageSnapshots: pages },
    });
    const xs = (sys.match(/x/g) ?? []).length;
    expect(xs).toBeLessThanOrEqual(WRITE_WEB_HTML_MAX_CHARS + 200);
  });

  it('never asks for test.fixme: ungrounded steps are written from the DesignSpec and listed', () => {
    const sys = writeWebSkill.systemPrompt(baseCtx, twoPages);
    expect(sys).not.toMatch(/(emit|insert) a? ?`test\.fixme/);
    expect(sys).toMatch(/never .*test\.fixme/i);
    expect(sys).toMatch(/ungrounded/i);
    expect(sys).toMatch(/qairaMdSuggestions/);
  });

  it('does not dent confidence for a locator that exists only on a later page', () => {
    const out = {
      files: [
        {
          path: 'tests/x.spec.ts',
          contents:
            "// covers S1\ntest('S1: greets', async ({ page }) => {\n  await expect(page.getByTestId('greeting')).toHaveText('Hello, Demo User');\n});",
          kind: 'spec' as const,
          scenarioIds: ['S1'],
        },
      ],
      importsRequired: ['@playwright/test'],
      qairaMdSuggestions: [],
      selfReportedConfidence: 0.9,
      reasoning: 'r',
    };
    expect(writeWebSkill.confidenceFn(out, makeCtx(twoPages))).toBeCloseTo(0.9);
    const startPageOnly: WriteWebInput = {
      ...stubInput,
      appContext: { ...stubInput.appContext, pageSnapshot: index },
    };
    expect(writeWebSkill.confidenceFn(out, makeCtx(startPageOnly))).toBeLessThan(0.9);
  });
});
