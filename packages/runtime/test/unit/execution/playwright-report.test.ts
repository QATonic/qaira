import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  parsePlaywrightReport,
  type PlaywrightReport,
} from '../../../src/execution/playwright-report.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturesRoot = path.resolve(__dirname, '../../fixtures/playwright');

function loadFixture(name: string): PlaywrightReport {
  return JSON.parse(readFileSync(path.join(fixturesRoot, name), 'utf-8')) as PlaywrightReport;
}

describe('parsePlaywrightReport — empty / degenerate inputs', () => {
  it('returns zero results and zero summary on an empty report', () => {
    const { results, summary } = parsePlaywrightReport({});
    expect(results).toEqual([]);
    expect(summary).toEqual({
      passedCount: 0,
      failedCount: 0,
      flakyCount: 0,
      skippedCount: 0,
      blockedCount: 0,
      durationMs: 0,
    });
  });

  it('falls back to summed per-test duration when stats.duration missing', () => {
    const { summary } = parsePlaywrightReport({
      suites: [
        {
          title: 's',
          file: 'a.spec.ts',
          specs: [
            {
              title: 'S1',
              file: 'a.spec.ts',
              tests: [{ results: [{ status: 'passed', duration: 200 }] }],
            },
            {
              title: 'S2',
              file: 'a.spec.ts',
              tests: [{ results: [{ status: 'passed', duration: 300 }] }],
            },
          ],
        },
      ],
    });
    expect(summary.durationMs).toBe(500);
  });

  it('treats a test with no attempts as skipped (not passed)', () => {
    const { results } = parsePlaywrightReport({
      suites: [
        {
          title: 's',
          specs: [
            {
              title: 'S1',
              file: 'a.spec.ts',
              tests: [{ results: [] }],
            },
          ],
        },
      ],
    });
    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe('skipped');
  });
});

describe('parsePlaywrightReport — all-passed fixture', () => {
  it('flattens both specs to passed results', () => {
    const { results, summary } = parsePlaywrightReport(loadFixture('report-all-passed.json'));
    expect(results).toHaveLength(2);
    expect(results.every((r) => r.status === 'passed')).toBe(true);
    expect(summary.passedCount).toBe(2);
    expect(summary.failedCount).toBe(0);
    expect(summary.flakyCount).toBe(0);
    expect(summary.durationMs).toBe(1320);
  });

  it('joins suite + spec titles for the test name', () => {
    const { results } = parsePlaywrightReport(loadFixture('report-all-passed.json'));
    expect(results[0]?.name).toBe('auth/signup > S1: Happy path signup');
    expect(results[1]?.name).toBe('auth/signup > S2: Reject already-registered email');
  });

  it('preserves the spec source file path', () => {
    const { results } = parsePlaywrightReport(loadFixture('report-all-passed.json'));
    expect(results[0]?.file).toBe('tests/auth/signup/email-password-signup.spec.ts');
  });

  it('records zero retries when no retry happened', () => {
    const { results } = parsePlaywrightReport(loadFixture('report-all-passed.json'));
    expect(results.every((r) => r.retries === 0)).toBe(true);
  });
});

describe('parsePlaywrightReport — mixed fixture', () => {
  it('produces the expected per-test final statuses', () => {
    const { results } = parsePlaywrightReport(loadFixture('report-mixed.json'));
    expect(results.map((r) => r.status)).toEqual(['passed', 'failed', 'flaky', 'skipped']);
  });

  it('classifies retry-passed tests as flaky (not passed)', () => {
    const { results } = parsePlaywrightReport(loadFixture('report-mixed.json'));
    const flaky = results.find((r) => r.name.includes('Rate limit'));
    expect(flaky?.status).toBe('flaky');
    expect(flaky?.retries).toBe(1);
  });

  it('keeps error message + stack only on the truly-failed test', () => {
    const { results } = parsePlaywrightReport(loadFixture('report-mixed.json'));
    const failed = results.find((r) => r.status === 'failed');
    expect(failed?.errorMessage).toMatch(/Expected URL to match/);
    expect(failed?.errorStack).toMatch(/login\.spec\.ts:24/);

    const flaky = results.find((r) => r.status === 'flaky');
    expect(flaky?.errorMessage).toBeNull();
    expect(flaky?.errorStack).toBeNull();
  });

  it('collects attachment paths from the failed test', () => {
    const { results } = parsePlaywrightReport(loadFixture('report-mixed.json'));
    const failed = results.find((r) => r.status === 'failed');
    expect(failed?.attachments).toEqual([
      '/abs/runs/test-results/login-S2/screenshot.png',
      '/abs/runs/test-results/login-S2/trace.zip',
    ]);
  });

  it('aggregate counts match the four-test fixture', () => {
    const { summary } = parsePlaywrightReport(loadFixture('report-mixed.json'));
    expect(summary.passedCount).toBe(1);
    expect(summary.failedCount).toBe(1);
    expect(summary.flakyCount).toBe(1);
    expect(summary.skippedCount).toBe(1);
    expect(summary.durationMs).toBe(5400);
  });
});

describe('parsePlaywrightReport — nested suites + timedOut', () => {
  it('walks nested suites recursively', () => {
    const { results } = parsePlaywrightReport(loadFixture('report-nested-suites.json'));
    expect(results.map((r) => r.name)).toEqual([
      'checkout > address step > S1: User completes address',
      'checkout > payment step > S5: Payment failure recoverable',
    ]);
  });

  it('maps timedOut to failed and surfaces error from `errors[0]`', () => {
    const { results } = parsePlaywrightReport(loadFixture('report-nested-suites.json'));
    const timedOut = results.find((r) => r.name.includes('Payment failure'));
    expect(timedOut?.status).toBe('failed');
    expect(timedOut?.errorMessage).toMatch(/Test timed out/);
    expect(timedOut?.errorStack).toMatch(/multi-step\.spec\.ts:88/);
  });
});

describe('parsePlaywrightReport — status mapping edge cases', () => {
  it('maps interrupted to blocked', () => {
    const { results } = parsePlaywrightReport({
      suites: [
        {
          specs: [
            {
              title: 'S',
              file: 'a.spec.ts',
              tests: [{ results: [{ status: 'interrupted', duration: 50 }] }],
            },
          ],
        },
      ],
    });
    expect(results[0]?.status).toBe('blocked');
  });

  it('all-attempts-failed remains failed (no flaky misclassification)', () => {
    const { results } = parsePlaywrightReport({
      suites: [
        {
          specs: [
            {
              title: 'S',
              file: 'a.spec.ts',
              tests: [
                {
                  results: [
                    { status: 'failed', duration: 100, error: { message: 'first' } },
                    { status: 'failed', duration: 110, error: { message: 'second' } },
                    { status: 'failed', duration: 120, error: { message: 'third' } },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    expect(results[0]?.status).toBe('failed');
    expect(results[0]?.retries).toBe(2);
    // Last attempt's error wins.
    expect(results[0]?.errorMessage).toBe('third');
  });
});

// Defect 6: Playwright's JSON reporter colours error text whatever NO_COLOR /
// FORCE_COLOR say; the escapes must not reach storage or --json output.
describe('parsePlaywrightReport — coloured errors', () => {
  it('strips ANSI escape sequences from the error message and stack', () => {
    const report = loadFixture('report-coloured-error.json');
    const raw = report.suites![0]!.specs![0]!.tests![0]!.results![0]!.error!;
    expect(raw.message).toContain('\u001b[');
    const [result] = parsePlaywrightReport(report).results;
    expect(result!.errorMessage).not.toContain('\u001b');
    expect(result!.errorStack).not.toContain('\u001b');
    expect(result!.errorMessage).toMatch(
      /^Error: expect\(locator\)\.toHaveText\(expected\) failed/,
    );
    expect(result!.errorMessage).toContain('Expected: "Hello, Demo User"');
  });
});

// Live test H4: on a test timeout Playwright puts "Test timeout … exceeded"
// first and the action's call log ("waiting for getByTestId(…)") in
// errors[1]. Keeping only the first message hid the locator from healing.
describe('parsePlaywrightReport — every error of the attempt', () => {
  it('keeps the call log from errors[1] after the timeout message', () => {
    const { results } = parsePlaywrightReport({
      suites: [
        {
          specs: [
            {
              title: 'S1: logs in',
              file: 'auth.spec.ts',
              tests: [
                {
                  results: [
                    {
                      status: 'timedOut',
                      duration: 30_000,
                      error: { message: 'Test timeout of 30000ms exceeded.' },
                      errors: [
                        { message: 'Test timeout of 30000ms exceeded.' },
                        {
                          message:
                            "Error: locator.click: Test timeout of 30000ms exceeded.\nCall log:\n  - waiting for getByTestId('login-button')\n",
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    const message = results[0]?.errorMessage ?? '';
    expect(message.startsWith('Test timeout of 30000ms exceeded.')).toBe(true);
    expect(message).toContain("waiting for getByTestId('login-button')");
    // The duplicate first message (error === errors[0]) is not repeated.
    expect(
      message.split('\n\n').filter((p) => p === 'Test timeout of 30000ms exceeded.'),
    ).toHaveLength(1);
  });
});

// Qaira-001: verdicts must match Playwright's, including test.fail().
describe('parsePlaywrightReport — expected status (test.fail) and blockers', () => {
  const one = (test: {
    expectedStatus?: string;
    results: Array<Record<string, unknown>>;
  }): ReturnType<typeof parsePlaywrightReport> =>
    parsePlaywrightReport({
      suites: [{ specs: [{ title: 'S', file: 'a.spec.ts', tests: [test as never] }] }],
    });

  it.each([
    ['ordinary pass', undefined, ['passed'], 'passed'],
    ['ordinary failure', undefined, ['failed'], 'failed'],
    ['expected failure that fails', 'failed', ['failed'], 'passed'],
    ['expected failure that passes', 'failed', ['passed'], 'failed'],
    ['expected failure that times out', 'failed', ['timedOut'], 'failed'],
    ['skipped', 'skipped', ['skipped'], 'skipped'],
    ['retry to pass', undefined, ['failed', 'passed'], 'flaky'],
    ['expected failure flaky on retry', 'failed', ['passed', 'failed'], 'flaky'],
  ])('%s', (_name, expectedStatus, statuses, want) => {
    const { results } = one({
      ...(expectedStatus !== undefined ? { expectedStatus } : {}),
      results: statuses.map((status) => ({
        status,
        duration: 10,
        ...(status === 'failed' ? { error: { message: 'boom' } } : {}),
      })),
    });
    expect(results[0]?.status).toBe(want);
  });

  it('says why an expected failure counts as failed when it passes', () => {
    const { results, summary } = one({
      expectedStatus: 'failed',
      results: [{ status: 'passed', duration: 10 }],
    });
    expect(results[0]?.errorMessage).toBe('Expected to fail, but passed.');
    expect(summary.failedCount).toBe(1);
  });

  it('reports a deliberate BLOCKED throw as blocked, with its reason', () => {
    const { results, summary } = one({
      results: [
        {
          status: 'failed',
          duration: 5,
          error: { message: 'Error: BLOCKED: the 404 error body is not documented' },
        },
      ],
    });
    expect(results[0]?.status).toBe('blocked');
    expect(results[0]?.errorMessage).toContain('BLOCKED: the 404 error body');
    expect(summary).toMatchObject({ failedCount: 0, blockedCount: 1 });
  });

  it('keeps an ordinary failure that merely mentions BLOCKED as a failure', () => {
    const { results } = one({
      results: [
        { status: 'failed', duration: 5, error: { message: 'expected "BLOCKED: x" to equal ""' } },
      ],
    });
    expect(results[0]?.status).toBe('failed');
  });
});
