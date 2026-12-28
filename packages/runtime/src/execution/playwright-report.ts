import { stripVTControlCharacters } from 'node:util';
import type { TestResultStatus } from '@qaira/shared';

/**
 * Subset of Playwright's JSON reporter shape that Qaira depends on.
 * Pinned to a permissive read-side shape: every nested field is
 * defensively-typed because Playwright's reporter has churned across
 * minor versions (`projectName` was added in 1.36, `attachments[].path`
 * vs `attachments[].body`, etc.). We only read what we use.
 *
 * Reference: https://playwright.dev/docs/test-reporters#json-reporter
 */
export interface PlaywrightReport {
  config?: unknown;
  suites?: PlaywrightSuite[];
  errors?: Array<{ message?: string; stack?: string }>;
  stats?: {
    expected?: number;
    unexpected?: number;
    flaky?: number;
    skipped?: number;
    duration?: number;
    startTime?: string;
  };
}

export interface PlaywrightSuite {
  title?: string;
  file?: string;
  specs?: PlaywrightSpec[];
  suites?: PlaywrightSuite[];
}

export interface PlaywrightSpec {
  title?: string;
  file?: string;
  ok?: boolean;
  tests?: PlaywrightTest[];
}

export interface PlaywrightTest {
  expectedStatus?: string;
  results?: PlaywrightTestResult[];
}

export interface PlaywrightTestResult {
  status?: 'passed' | 'failed' | 'timedOut' | 'skipped' | 'interrupted';
  duration?: number;
  retry?: number;
  error?: { message?: string; stack?: string; value?: string };
  errors?: Array<{ message?: string; stack?: string }>;
  attachments?: Array<{
    name?: string;
    path?: string;
    contentType?: string;
  }>;
}

/**
 * One row's worth of data flattened from a Playwright report. Keeps
 * just the fields Qaira needs for `test_results` storage, classify,
 * and the streaming output.
 */
export interface ParsedTestResult {
  /** Joined `suite > spec` title (the human-readable test name). */
  name: string;
  /** Source file relative to the playwright project root. */
  file: string;
  /** Final outcome after applying retry-collapse semantics. */
  status: TestResultStatus;
  /** Sum of all attempt durations in ms. */
  durationMs: number;
  /** First-attempt error message, if the test ultimately failed. */
  errorMessage: string | null;
  /** First-attempt error stack, if the test ultimately failed. */
  errorStack: string | null;
  /** Attachment file paths (screenshots / videos / traces). */
  attachments: string[];
  /** Number of retries Playwright recorded (length-1 when retry happened). */
  retries: number;
}

/**
 * Aggregate counts derived from the flattened test results — these
 * map directly to the `runs` row's count columns.
 */
export interface ParsedReportSummary {
  passedCount: number;
  failedCount: number;
  flakyCount: number;
  skippedCount: number;
  /** Deliberately blocked or interrupted tests (not stored as a runs column). */
  blockedCount: number;
  durationMs: number;
}

/**
 * Map a Playwright per-attempt status onto the Qaira TestResultStatus
 * vocabulary. `interrupted` (worker killed mid-test) maps to `blocked`
 * — the test never got to assert, so calling it `failed` would mislead
 * the classifier. `timedOut` collapses to `failed` because the test
 * did run, it just exceeded its budget.
 */
function statusFromAttempt(s: string | undefined): TestResultStatus {
  switch (s) {
    case 'passed':
      return 'passed';
    case 'skipped':
      return 'skipped';
    case 'interrupted':
      return 'blocked';
    case 'timedOut':
    case 'failed':
    default:
      return 'failed';
  }
}

/** The message Playwright gives a `test.fail()` test that passed. */
export const UNEXPECTED_PASS_MESSAGE = 'Expected to fail, but passed.';

/**
 * A deliberately blocked scenario: a generated test whose first statement is
 * `throw new Error('BLOCKED: <what is missing>')` because a contract or fixture
 * it needs does not exist. It is a coverage gap, not an application failure.
 */
export const BLOCKED_ERROR = /^(?:Error: )?BLOCKED:/u;

/**
 * Collapse multiple attempts (Playwright's retry behaviour) into a single
 * final status, judged as Playwright judges it: an attempt is as expected
 * when its status equals the test's `expectedStatus` (`failed` under
 * `test.fail()`, otherwise `passed`).
 *
 *   - skipped                                                → skipped
 *   - interrupted                                            → blocked
 *   - last attempt as expected, an earlier one not           → flaky
 *   - last attempt as expected                               → passed
 *   - last attempt not as expected                           → failed
 *
 * So an expected failure that fails is `passed`, and one that passes is
 * `failed` (Qaira-001). A retry-passing test is flaky, not green.
 */
function collapseAttempts(
  attempts: PlaywrightTestResult[],
  expectedStatus: string | undefined,
): TestResultStatus {
  if (attempts.length === 0) return 'skipped';
  const expected = expectedStatus === 'failed' ? 'failed' : 'passed';
  const asExpected = (a: PlaywrightTestResult | undefined): boolean =>
    expected === 'failed' ? a?.status === 'failed' : a?.status === 'passed';
  const last = attempts[attempts.length - 1];
  const lastStatus = statusFromAttempt(last?.status);
  if (lastStatus === 'skipped' || lastStatus === 'blocked') return lastStatus;
  if (asExpected(last)) {
    const earlierUnexpected = attempts
      .slice(0, -1)
      .some((a) => statusFromAttempt(a.status) !== 'skipped' && !asExpected(a));
    return earlierUnexpected ? 'flaky' : 'passed';
  }
  return 'failed';
}

function toPosixPath(p: string): string {
  return p.replace(/\\/gu, '/');
}

function flattenSuite(
  suite: PlaywrightSuite,
  parentTitles: string[],
  out: ParsedTestResult[],
): void {
  // A file suite is titled with its path, which uses backslashes on Windows;
  // forward slashes keep names and files the same on every OS (OpenAI live run).
  const title =
    suite.title !== undefined &&
    suite.file !== undefined &&
    toPosixPath(suite.title) === toPosixPath(suite.file)
      ? toPosixPath(suite.title)
      : suite.title;
  const childTitles = title ? [...parentTitles, title] : parentTitles;
  for (const child of suite.suites ?? []) {
    flattenSuite(child, childTitles, out);
  }
  for (const spec of suite.specs ?? []) {
    const specTitle = [...childTitles, spec.title ?? ''].filter((s) => s.length > 0).join(' > ');
    const file = toPosixPath(spec.file ?? suite.file ?? '');
    for (const test of spec.tests ?? []) {
      const attempts = test.results ?? [];
      let status = collapseAttempts(attempts, test.expectedStatus);
      // Playwright's JSON reporter returns float ms (e.g. 42.7); our
      // schema (and downstream classify.result inputs) require integer
      // ms. Round at the parser boundary so the rest of the pipeline
      // sees a consistent int.
      const durationMs = Math.round(attempts.reduce((sum, a) => sum + (a.duration ?? 0), 0));

      // Choose the most informative error: prefer the last failed
      // attempt's error (matches user expectation when reading the
      // result) but fall back to the first attempt's error if the
      // last attempt has no error block but earlier ones do.
      let errorMessage: string | null = null;
      let errorStack: string | null = null;
      for (let i = attempts.length - 1; i >= 0; i--) {
        const a = attempts[i];
        if (!a) continue;
        const err = a.error ?? a.errors?.[0];
        if (err?.message !== undefined && err.message.length > 0) {
          // Every distinct message of the attempt, primary first: on a test
          // timeout errors[1] holds the action's call log ("waiting for
          // getByTestId(…)"), the only place the failing locator is named
          // (live test H4).
          const messages: string[] = [];
          for (const m of [err.message, ...(a.errors ?? []).map((e) => e.message)]) {
            if (m !== undefined && m.length > 0 && !messages.includes(m)) messages.push(m);
          }
          // Playwright's JSON reporter colours error text whatever NO_COLOR /
          // FORCE_COLOR say. Strip the escapes once here so storage, --json
          // output and model prompts all get plain text (defect 6).
          errorMessage = stripVTControlCharacters(messages.join('\n\n'));
          errorStack = err.stack !== undefined ? stripVTControlCharacters(err.stack) : null;
          break;
        }
      }
      // A `test.fail()` test that passed carries no error of its own.
      if (
        status === 'failed' &&
        test.expectedStatus === 'failed' &&
        attempts.at(-1)?.status === 'passed'
      ) {
        errorMessage = UNEXPECTED_PASS_MESSAGE;
        errorStack = null;
      }
      // A deliberate blocker is reported as blocked, with its reason.
      if (status === 'failed' && errorMessage !== null && BLOCKED_ERROR.test(errorMessage)) {
        status = 'blocked';
      }
      // Don't surface error for passed/flaky/skipped outcomes — the
      // last attempt succeeded, so the earlier failure is part of the
      // flakiness signal but not the "current" error.
      if (status !== 'failed' && status !== 'blocked') {
        errorMessage = null;
        errorStack = null;
      }

      const attachments: string[] = [];
      for (const a of attempts) {
        for (const att of a.attachments ?? []) {
          if (typeof att.path === 'string' && att.path.length > 0) {
            attachments.push(att.path);
          }
        }
      }

      out.push({
        name: specTitle,
        file,
        status,
        durationMs,
        errorMessage,
        errorStack,
        attachments,
        retries: Math.max(0, attempts.length - 1),
      });
    }
  }
}

/**
 * Walk a Playwright JSON report and return a flat list of ParsedTestResult
 * plus aggregate counts. Robust against partial / malformed reports —
 * unknown shapes resolve to "skipped" rather than throwing, so a
 * crashed-Playwright run still produces a usable record.
 */
export function parsePlaywrightReport(report: PlaywrightReport): {
  results: ParsedTestResult[];
  summary: ParsedReportSummary;
} {
  const results: ParsedTestResult[] = [];
  for (const suite of report.suites ?? []) {
    flattenSuite(suite, [], results);
  }

  const summary: ParsedReportSummary = {
    passedCount: 0,
    failedCount: 0,
    flakyCount: 0,
    skippedCount: 0,
    blockedCount: 0,
    // Round Playwright's float duration to int (see flattenSuite for
    // why — schema requires integer ms across the pipeline).
    durationMs: Math.round(report.stats?.duration ?? 0),
  };
  for (const r of results) {
    if (r.status === 'passed') summary.passedCount++;
    else if (r.status === 'failed') summary.failedCount++;
    else if (r.status === 'flaky') summary.flakyCount++;
    else if (r.status === 'skipped') summary.skippedCount++;
    // 'blocked' has no runs-table column; it is counted here for the run's
    // status and output, and kept in the per-test rows.
    else if (r.status === 'blocked') summary.blockedCount++;
  }
  // If the reporter didn't emit a top-level duration, fall back to the
  // sum of per-test durations — better than 0.
  if (summary.durationMs === 0) {
    summary.durationMs = results.reduce((sum, r) => sum + r.durationMs, 0);
  }
  return { results, summary };
}
