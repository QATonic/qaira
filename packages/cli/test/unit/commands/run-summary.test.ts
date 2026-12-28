import { describe, expect, it } from 'vitest';
import { renderRunSummary, type RunSummary } from '../../../src/commands/run-summary.js';

function summaryWith(heal: NonNullable<RunSummary['heal']>): RunSummary {
  return { classifications: [], heal, defects: [] };
}

// OpenAI live run (O7): a proposed wait was offered "Apply with … --auto",
// which Qaira then always refuses (only locator swaps are applied).
describe('renderRunSummary — proposed heals', () => {
  const base = {
    status: 'proposed' as const,
    testName: 'auth.spec.ts > logs in',
    specPath: 'tests/auth.spec.ts',
    mode: 'LITE',
    oldLocator: "page.getByTestId('login')",
  };

  it('offers qaira fix --auto for a locator swap', () => {
    const text = renderRunSummary(
      summaryWith({ ...base, fixKind: 'selector_updated', newLocator: "page.getByTestId('go')" }),
      { noDefect: false },
    );
    expect(text).toContain('Apply with: qaira fix tests/auth.spec.ts');
  });

  it('asks for a manual edit when the proposal is not a locator swap', () => {
    const text = renderRunSummary(
      summaryWith({
        ...base,
        fixKind: 'wait_added',
        newLocator: "await expect(page.getByTestId('login')).toBeVisible()",
      }),
      { noDefect: false },
    );
    expect(text).not.toContain('Apply with');
    expect(text).toContain('Suggested change (edit the test by hand');
  });
});

// A failure an earlier run already filed is reported as such, not silently
// skipped (maintainer decision, 2026-10-17).
describe('renderRunSummary — already-filed defects', () => {
  it('names the earlier report', () => {
    const text = renderRunSummary(
      {
        classifications: [],
        heal: null,
        defects: [
          {
            testName: 'auth.spec.ts > greeting',
            target: 'github',
            success: true,
            alreadyFiled: true,
            url: 'https://github.com/acme/app/issues/7',
          },
        ],
      },
      { noDefect: false },
    );
    expect(text).toContain(
      'already filed (github): auth.spec.ts > greeting → https://github.com/acme/app/issues/7',
    );
  });
});
