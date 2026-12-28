import { describe, expect, it } from 'vitest';
import { DefectCreateInput, defectCreateSkill } from '../../../src/execution/defect-create.js';

const baseCtx = {
  workflowId: 'wf-test',
  projectMemory: '',
  prior: {},
  auditLogger: null as never,
  llm: null as never,
};

const input = DefectCreateInput.parse({
  source: 'test_failure',
  context: {
    workflowId: 'wf-1',
    testFile: 'auth.spec.ts',
    testName: 'auth.spec.ts > dashboard shows greeting',
    testSource:
      "test('dashboard shows greeting', async ({ page }) => {\n  await page.goto('http://127.0.0.1:8765/dashboard.html');\n  await expect(page.getByTestId('greeting')).toHaveText('Hello, Demo User');\n});",
    assertion: {
      matcher: 'toHaveText',
      locator: "getByTestId('greeting')",
      expected: '"Hello, Demo User"',
      received: '"Hello, demo"',
    },
    failingError: 'Error: expect(locator).toHaveText(expected) failed',
    reproSteps: [
      'Open http://127.0.0.1:8765/dashboard.html',
      `Check that getByTestId('greeting') has text "Hello, Demo User"`,
    ],
    expectedBehavior: `getByTestId('greeting') has text "Hello, Demo User"`,
    actualBehavior: `getByTestId('greeting') has text "Hello, demo"`,
    severity: 'high',
  },
  target: { integration: 'stdout' },
});

// Defect 19: the report may only state facts it was given.
describe('defect.create — grounding', () => {
  it('accepts the failing test code and the assertion values as input', () => {
    expect(input.context.testSource).toContain("toHaveText('Hello, Demo User')");
    expect(input.context.assertion?.received).toBe('"Hello, demo"');
  });

  it('the system prompt requires every Steps / Expected / Actual fact to come from the inputs', () => {
    const sys = defectCreateSkill.systemPrompt(baseCtx, input);
    expect(sys).toMatch(/Grounding rule/);
    expect(sys).toMatch(/test code/);
    expect(sys).toMatch(/assertion's expected and received values/);
    expect(sys).toMatch(/Steps to Reproduce: use context\.reproSteps/);
    expect(sys).toMatch(/Project context is background only/);
  });

  it('the user prompt carries the test code and the assertion', () => {
    const user = defectCreateSkill.userPrompt(baseCtx, input);
    expect(user).toContain("await page.goto('http://127.0.0.1:8765/dashboard.html');");
    expect(user).toContain('"received": "\\"Hello, demo\\""');
  });
});
