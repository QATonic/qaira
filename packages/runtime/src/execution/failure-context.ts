import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

/**
 * The failure-time page of a test from an earlier run, for `qaira fix`, which
 * has no attachment list: Playwright's `test-results/<slug>/error-context.md`
 * names its test ("- Name: auth.spec.ts >> logs in"), matched here against
 * the stored test name ("auth.spec.ts > logs in"). Best effort: a custom
 * `outputDir` or a cleaned folder yields null.
 *
 * @param cwd Project root (where `test-results/` lives).
 * @param testName The stored test name.
 */
export function findPageAtFailure(cwd: string, testName: string): string | null {
  const root = path.join(cwd, 'test-results');
  if (!existsSync(root)) return null;
  const wanted = normalizeName(testName);
  let dirs: string[];
  try {
    dirs = readdirSync(root);
  } catch {
    return null;
  }
  for (const dir of dirs) {
    const file = path.join(root, dir, 'error-context.md');
    if (!existsSync(file)) continue;
    let text: string;
    try {
      text = readFileSync(file, 'utf-8');
    } catch {
      continue;
    }
    const name = /^- Name: (.+)$/mu.exec(text)?.[1];
    if (name !== undefined && normalizeName(name) === wanted) return pageAtFailure([file]);
  }
  return null;
}

function normalizeName(name: string): string {
  return name
    .replaceAll('\\', '/')
    .replace(/\s*>>?\s*/gu, ' > ')
    .trim();
}

/** Most characters of the failure-time page snapshot passed to a model. */
export const FAILURE_PAGE_MAX_CHARS = 4_000;

/**
 * The accessibility snapshot of the page a test was on when it failed, from
 * the `error-context.md` attachment Playwright (1.52+) writes for a failed
 * test. The classifier and the healer otherwise only saw the error text and
 * a fresh capture of `app.baseUrl` (OpenAI live run: a test that landed on a
 * 404 page was filed as a real bug, and pages behind a login could not be
 * healed).
 *
 * @param attachmentPaths The test result's attachment file paths.
 * @returns The snapshot text, capped at {@link FAILURE_PAGE_MAX_CHARS}, or
 *   null when there is no readable snapshot.
 */
export function pageAtFailure(attachmentPaths: readonly string[]): string | null {
  const file = attachmentPaths.find((p) => path.basename(p) === 'error-context.md');
  if (file === undefined || !existsSync(file)) return null;
  let text: string;
  try {
    text = readFileSync(file, 'utf-8');
  } catch {
    return null;
  }
  // A "# Page snapshot" section (e.g. after a timeout), else the bare yaml
  // block an assertion failure writes after its error details.
  const match =
    /^# Page snapshot\s*\n+```[a-z]*\r?\n([\s\S]*?)\r?\n```/mu.exec(text) ??
    /^```yaml\r?\n([\s\S]*?)\r?\n```/mu.exec(text);
  const snapshot = match?.[1]?.trim();
  if (snapshot === undefined || snapshot.length === 0) return null;
  return snapshot.length > FAILURE_PAGE_MAX_CHARS
    ? `${snapshot.slice(0, FAILURE_PAGE_MAX_CHARS)}\n… truncated`
    : snapshot;
}
