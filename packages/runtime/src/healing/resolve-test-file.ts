import { existsSync } from 'node:fs';
import path from 'node:path';

/**
 * Resolve a Playwright report's test-file path to a real, project-
 * relative path on disk.
 *
 * Playwright reports `spec.file` relative to its own `testDir`, so the
 * value stored in `test_results.test_file` is e.g. `login.spec.ts`
 * rather than `tests/login.spec.ts`. Both `qaira fix` and the
 * orchestrator's `healing` state need the on-disk path before they can
 * read/patch the file — otherwise `applyLocatorFix` hits ENOENT.
 *
 * Tries the value as-is first (covers absolute or already-prefixed
 * paths), then the configured testDir, then common defaults. Returns a
 * project-relative path (or the original absolute path) — the first
 * candidate that exists, or the input unchanged when nothing matches.
 */
export function resolveTestFile(testFile: string, cwd: string, configuredTestDir?: string): string {
  if (path.isAbsolute(testFile)) return testFile;
  const candidateDirs = ['', configuredTestDir ?? 'tests', 'tests', 'test', 'e2e'];
  for (const dir of candidateDirs) {
    if (dir === undefined) continue;
    if (existsSync(path.join(cwd, dir, testFile))) {
      return path.join(dir, testFile);
    }
  }
  return testFile;
}
