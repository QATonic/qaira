/**
 * Live test: six defects were filed for about two root causes. Tests that
 * failed the same way now share one report.
 */
import { describe, expect, it } from 'vitest';
import type { TestResultRow } from '@qaira/shared';
import { groupBySignature } from '../../../src/orchestrator/state-handlers/handlers.js';

const assertion = (locator: string, received: string): string =>
  `Error: expect(locator).toBeHidden() failed\n\nLocator:  ${locator}\nExpected: hidden\nReceived: ${received}\n`;

function row(id: string, errorMessage: string | null): TestResultRow {
  return {
    id,
    runId: 'r',
    testName: `cart.spec.ts > ${id}`,
    testFile: 'cart.spec.ts',
    status: 'failed',
    durationMs: 1,
    errorMessage,
    errorStack: null,
    classification: null,
  };
}

describe('groupBySignature', () => {
  it('groups identical assertion failures and keeps different ones apart', () => {
    const groups = groupBySignature([
      row('a', assertion("getByTestId('badge')", 'visible')),
      row('b', assertion("getByTestId('badge')", 'visible')),
      row('c', assertion("getByTestId('total')", 'visible')),
      row('d', 'TimeoutError: page.goto: Timeout 30000ms exceeded.'),
      row('e', 'TimeoutError: page.goto: Timeout 15000ms exceeded.'),
      row('f', null),
      row('g', null),
    ]);
    expect(groups.map((g) => g.map((r) => r.id))).toEqual([
      ['a', 'b'],
      ['c'],
      ['d', 'e'],
      ['f'],
      ['g'],
    ]);
  });
});
