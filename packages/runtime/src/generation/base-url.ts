/**
 * Keep generated web tests environment-independent (defect 16).
 *
 * Absolute URLs on the app's origin are rewritten to relative paths, and when
 * the project's playwright.config sets no `baseURL` (so relative navigation
 * would fail) a warning proposes one. Qaira only reads the config; it never
 * writes it (CLAUDE.md hard rule #10). Both findings are advisory review notes
 * in the generation validation report.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { relativizeBaseUrl } from '@qaira/shared';
import type { GeneratedTestDiagnostic } from '../validation/types.js';

const CONFIG_NAMES = [
  'playwright.config.ts',
  'playwright.config.mts',
  'playwright.config.cts',
  'playwright.config.js',
  'playwright.config.mjs',
  'playwright.config.cjs',
];

/** Navigation to a root-relative path, which needs a baseURL to resolve. */
const RELATIVE_NAVIGATION = /\.goto\(\s*['"`]\//u;

/**
 * Whether the project's Playwright config sets `baseURL`. A text check, not an
 * evaluation (config code is never executed); a config that builds `use` in an
 * unusual way may be misread, which only affects an advisory warning.
 */
export function playwrightConfigSetsBaseUrl(cwd: string): boolean {
  for (const name of CONFIG_NAMES) {
    const file = path.join(cwd, name);
    if (existsSync(file)) return /\bbaseURL\s*:/u.test(readFileSync(file, 'utf8'));
  }
  return false;
}

/**
 * Rewrite origin-absolute URLs in generated files and collect review notes.
 *
 * @param files Generated files (project-relative paths).
 * @param baseUrl The app base URL used for generation (`app.baseUrl`).
 * @param cwd Project root, to locate playwright.config.
 */
export function applyBaseUrlPolicy<F extends { path: string; contents: string }>(
  files: readonly F[],
  baseUrl: string,
  cwd: string,
): { files: F[]; diagnostics: GeneratedTestDiagnostic[] } {
  const diagnostics: GeneratedTestDiagnostic[] = [];
  let origin: string | undefined;
  try {
    origin = new URL(baseUrl).origin;
  } catch {
    origin = undefined;
  }
  const out = files.map((file) => {
    if (origin === undefined) return file;
    const { contents, count } = relativizeBaseUrl(file.contents, baseUrl);
    if (count === 0) return file;
    diagnostics.push({
      code: 'qaira.validation.base_url_rewritten',
      severity: 'warning',
      message: `Rewrote ${count} absolute URL${count === 1 ? '' : 's'} on ${origin} to relative paths; Playwright's baseURL supplies the origin, so the test runs on any environment.`,
      file: file.path,
    });
    return { ...file, contents };
  });
  const navigatesRelatively = out.some((file) => RELATIVE_NAVIGATION.test(file.contents));
  if (origin !== undefined && navigatesRelatively && !playwrightConfigSetsBaseUrl(cwd)) {
    diagnostics.push({
      code: 'qaira.validation.base_url_unconfigured',
      severity: 'warning',
      message:
        'These tests navigate with relative paths, but playwright.config sets no baseURL, so ' +
        `they cannot resolve them. Add to playwright.config: use: { baseURL: process.env.BASE_URL ?? '${origin}' } ` +
        '(set BASE_URL to run against staging or CI). Qaira does not edit playwright.config.',
    });
  }
  return { files: out, diagnostics };
}
