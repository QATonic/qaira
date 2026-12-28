/**
 * Verify a heal on the healed test alone (defect 13).
 *
 * Re-running a whole spec file and requiring zero failures let any unrelated
 * failing test in that file roll back a correct heal. These helpers narrow the
 * re-run to the healed test and judge the heal on that test's result only.
 */

/**
 * Build a `--grep` pattern that selects the healed test.
 *
 * Playwright matches `--grep` against the project, file, describe titles and
 * test title joined by spaces, with tags spliced in after each title, so only
 * the test's own title is reliably contiguous. The pattern is that title with
 * every character other than `[A-Za-z0-9_-]` replaced by `.`: regex
 * metacharacters in titles are neutralised (each `.` still matches the literal
 * character), and the result contains nothing `cmd.exe` interprets, which
 * matters because Playwright is reached through `npx.cmd` on Windows. One `.`
 * per UTF-16 unit matches Playwright's non-unicode RegExp. The pattern is not
 * anchored; it may select a few same-titled tests, which is harmless because
 * `judgeHealedTest` decides on the exact test name.
 *
 * @param testName The reported test name (`file > describe… > title`).
 */
export function healedTestGrep(testName: string): string {
  const segments = testName.split(' > ');
  const title = segments[segments.length - 1] ?? testName;
  let out = '';
  for (let i = 0; i < title.length; i++) {
    const ch = title[i]!;
    out += /[A-Za-z0-9_-]/u.test(ch) ? ch : '.';
  }
  return out;
}

export type HealedTestJudgement<R> = {
  /** `not_run`: the healed test is absent from the results or was skipped. */
  outcome: 'passed' | 'failed' | 'not_run';
  /** The healed test's own result row, when it ran. */
  healed?: R;
  /** Other failing tests in the re-run — reported, never held against the heal. */
  unrelatedFailures: R[];
};

/**
 * Judge a heal on the healed test's own result.
 *
 * @param results Result rows from the re-run.
 * @param testName Exact reported name of the healed test.
 */
export function judgeHealedTest<R extends { testName: string; status: string }>(
  results: readonly R[],
  testName: string,
): HealedTestJudgement<R> {
  const healed = results.find((r) => r.testName === testName);
  const unrelatedFailures = results.filter((r) => r.testName !== testName && r.status === 'failed');
  if (healed === undefined || healed.status === 'skipped' || healed.status === 'blocked') {
    return { outcome: 'not_run', ...(healed ? { healed } : {}), unrelatedFailures };
  }
  const passed = healed.status === 'passed' || healed.status === 'flaky';
  return { outcome: passed ? 'passed' : 'failed', healed, unrelatedFailures };
}
