/**
 * Defect 13: a heal is verified on the healed test alone.
 */
import { describe, expect, it } from 'vitest';
import { healedTestGrep, judgeHealedTest } from '../../../src/healing/verify-target.js';

/** What Playwright 1.56 matches --grep against: titles (and tags) joined by spaces. */
const grepTitle = (...parts: string[]): string => ['', '', ...parts].join(' ');

describe('healedTestGrep', () => {
  it('targets the test title (last segment of the reported name)', () => {
    const re = new RegExp(healedTestGrep('auth.spec.ts > login button submits credentials'), 'gi');
    expect(re.test(grepTitle('auth.spec.ts', 'login button submits credentials'))).toBe(true);
    re.lastIndex = 0;
    expect(re.test(grepTitle('auth.spec.ts', 'dashboard shows greeting'))).toBe(false);
  });

  it('neutralises regex metacharacters in titles and still matches the literal title', () => {
    const title = 'price (USD) [x] $5.00 | a^b * c+ ? {2} \\d';
    const pattern = healedTestGrep(`cart.spec.ts > ${title}`);
    // No live regex operators survive: only literals and the `.` wildcard.
    expect(pattern).toMatch(/^[A-Za-z0-9_.-]+$/);
    expect(() => new RegExp(pattern)).not.toThrow();
    expect(new RegExp(pattern, 'gi').test(grepTitle('cart.spec.ts', title))).toBe(true);
    // A title that only shares a prefix does not match.
    expect(new RegExp(pattern, 'gi').test(grepTitle('cart.spec.ts', 'price (USD)'))).toBe(false);
  });

  it('survives tags Playwright appends to the grep title', () => {
    const re = new RegExp(healedTestGrep('a.spec.ts > Checkout > pays by card'), 'gi');
    expect(re.test(grepTitle('a.spec.ts', 'Checkout', '@smoke', 'pays by card', '@p1'))).toBe(true);
  });

  it('uses one wildcard per UTF-16 unit so non-ASCII titles still match', () => {
    const title = 'naïve café 🚀 ok';
    const re = new RegExp(healedTestGrep(`x.spec.ts > ${title}`));
    expect(re.test(grepTitle('x.spec.ts', title))).toBe(true);
  });

  it('contains no characters cmd.exe interprets', () => {
    expect(healedTestGrep('a > 100% done & "quoted" <b> ^caret | pipe')).not.toMatch(/[%&"<>^|\s]/);
  });
});

describe('judgeHealedTest', () => {
  const row = (testName: string, status: string) => ({ testName, status });
  const healed = 'auth.spec.ts > login button submits credentials';

  it('passes on the healed test alone and lists other failures as unrelated', () => {
    const j = judgeHealedTest(
      [row(healed, 'passed'), row('auth.spec.ts > dashboard shows greeting', 'failed')],
      healed,
    );
    expect(j.outcome).toBe('passed');
    expect(j.unrelatedFailures.map((r) => r.testName)).toEqual([
      'auth.spec.ts > dashboard shows greeting',
    ]);
  });

  it('counts a flaky pass (passed on retry) as passed', () => {
    expect(judgeHealedTest([row(healed, 'flaky')], healed).outcome).toBe('passed');
  });

  it('fails when the healed test fails, even if everything else passes', () => {
    const j = judgeHealedTest(
      [row(healed, 'failed'), row('auth.spec.ts > other', 'passed')],
      healed,
    );
    expect(j.outcome).toBe('failed');
    expect(j.unrelatedFailures).toEqual([]);
  });

  it('reports not_run when the healed test is missing from the results', () => {
    expect(judgeHealedTest([row('auth.spec.ts > other', 'passed')], healed).outcome).toBe(
      'not_run',
    );
    expect(judgeHealedTest([row(healed, 'skipped')], healed).outcome).toBe('not_run');
  });
});
