/**
 * Which tests belong to a generation workflow.
 *
 * `qaira test --run` must execute, summarize, and file defects for exactly the
 * spec files its writing skill produced — never the user's other specs
 * (defect 11). These helpers derive that set from the workflow's prior
 * outputs and match Playwright result rows against it.
 */

/** Playwright's default `testMatch`: `**\/*.@(spec|test).?(c|m)[jt]s?(x)`. */
const SPEC_FILE = /\.(spec|test)\.[cm]?[jt]sx?$/u;

/** Per-file outcome counts for a generated spec. */
export type GeneratedFileSummary = {
  file: string;
  passed: number;
  failed: number;
  flaky: number;
  skipped: number;
  total: number;
};

/**
 * Spec files written by this workflow's `write.web` / `write.api` step.
 * Support files (page objects, auth helpers) are excluded: they hold no tests.
 *
 * @param prior The workflow's prior skill outputs.
 * @returns Project-relative spec paths in generation order, or `null` when the
 *   workflow has no writing output (e.g. a run-only workflow).
 */
export function generatedSpecFiles(prior: Record<string, unknown>): string[] | null {
  const write = (prior['write.web'] ?? prior['write.api']) as { files?: unknown } | undefined;
  if (write === undefined || !Array.isArray(write.files)) return null;
  return write.files
    .map((f) => (f as { path?: unknown }).path)
    .filter((p): p is string => typeof p === 'string' && SPEC_FILE.test(p));
}

function normalize(p: string): string {
  return p.replace(/\\/gu, '/').replace(/^\.\//u, '');
}

/**
 * Whether a Playwright result's file is one of the generated specs.
 *
 * Playwright reports files relative to its test directory, which is normally
 * Qaira's `testDir` but may be any directory above it, up to the project root.
 * Those forms are accepted; a bare suffix match is deliberately not, so a
 * pre-existing `tests/auth.spec.ts` never counts as a generated
 * `tests/x/auth.spec.ts`.
 *
 * @param testFile The `testFile` of a test result row.
 * @param specFiles Project-relative generated spec paths.
 * @param testDir The workflow's test directory (project-relative).
 */
export function isGeneratedTestFile(
  testFile: string,
  specFiles: readonly string[],
  testDir: string,
): boolean {
  const file = normalize(testFile);
  const dir = normalize(testDir).replace(/\/+$/u, '');
  return specFiles.some((spec) => {
    const s = normalize(spec);
    if (s === file) return true;
    if (!s.endsWith(`/${file}`)) return false;
    // The base the report is relative to: the test directory itself, or a
    // directory above it when the user's Playwright testDir is wider than
    // Qaira's (e.g. `tests` vs `tests/api`; OpenAI live run). A base below
    // the test directory is a different file that only shares a suffix.
    const base = s.slice(0, s.length - file.length - 1);
    return base === dir || dir.startsWith(`${base}/`);
  });
}

/**
 * Count results per generated spec file. Results whose file is not a
 * generated spec are counted separately in `otherResults`; with explicit
 * file selection this should always be 0.
 *
 * @param specFiles Project-relative generated spec paths.
 * @param results Result rows (`testFile` + `status`).
 * @param testDir The workflow's test directory (project-relative).
 */
export function summarizeGeneratedRun(
  specFiles: readonly string[],
  results: ReadonlyArray<{ testFile: string; status: string }>,
  testDir: string,
): { files: GeneratedFileSummary[]; otherResults: number } {
  const files = specFiles.map((file) => ({
    file,
    passed: 0,
    failed: 0,
    flaky: 0,
    skipped: 0,
    total: 0,
  }));
  let otherResults = 0;
  for (const r of results) {
    const entry = files.find((f) => isGeneratedTestFile(r.testFile, [f.file], testDir));
    if (entry === undefined) {
      otherResults++;
      continue;
    }
    entry.total++;
    if (r.status === 'passed') entry.passed++;
    else if (r.status === 'failed') entry.failed++;
    else if (r.status === 'flaky') entry.flaky++;
    else if (r.status === 'skipped') entry.skipped++;
  }
  return { files, otherResults };
}
