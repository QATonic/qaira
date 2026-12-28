import { describe, expect, it } from 'vitest';
import { groundingWarningLines } from '../../../src/orchestrator/state-handlers/grounding-warnings.js';

const SPEC = [
  "test('S1: logs in', async ({ page }) => {",
  "  await page.getByTestId('pwd').fill('x');",
  '});',
  "test('S2: rejects a bad password', async ({ page }) => {",
  "  await page.getByTestId('pwd').fill('y');",
  "  await page.getByTestId('nope').click();",
  '});',
].join('\n');

// OpenAI live run (O12): the same locator was listed once per use, every time
// labelled with the first test that used it.
describe('groundingWarningLines', () => {
  it('lists each locator once and names every test that uses it', () => {
    const pwd = {
      expression: "getByTestId('pwd')",
      problem: 'missing' as const,
      count: 0,
      kind: 'testid' as const,
    };
    const nope = { ...pwd, expression: "getByTestId('nope')" };
    const lines = groundingWarningLines(
      SPEC,
      [pwd, pwd, nope],
      ['pwd — matched no element', 'pwd — matched no element', 'nope — matched no element'],
    );
    expect(lines).toEqual([
      '  • S1: logs in, S2: rejects a bad password: pwd — matched no element',
      '  • S2: rejects a bad password: nope — matched no element',
    ]);
  });
});
