/**
 * Plain messages for generated-test validation failures (live test H2): name
 * the file, line and rule, and suggest installing Playwright only when its
 * types are really missing.
 */
import type { GeneratedTestDiagnostic, GeneratedTestValidation } from './types.js';

/** The compiler could not resolve `@playwright/test`: an install problem, not the model's. */
export function isMissingPlaywrightTypes(d: GeneratedTestDiagnostic): boolean {
  return (
    d.severity === 'error' &&
    d.code === 'qaira.validation.ts2307' &&
    /['"]@playwright\/test['"]/u.test(d.message)
  );
}

/** `file:line:column message (code)` — the form the writer and the user both see. */
export function formatDiagnostic(d: GeneratedTestDiagnostic): string {
  const where =
    d.file === undefined
      ? ''
      : `${d.file}${d.line === undefined ? '' : `:${d.line}:${d.column ?? 1}`} `;
  return `${where}${d.message} (${d.code.replace(/^qaira\.validation\./u, '')})`;
}

/** The failure reason for a suite that still fails validation. */
export function validationFailureMessage(
  report: GeneratedTestValidation,
  opts: { afterRepair?: boolean; retry: string },
): string {
  const errors = report.diagnostics.filter((d) => d.severity === 'error');
  if (errors.some(isMissingPlaywrightTypes)) {
    return (
      '@playwright/test is not installed in this project, so the generated tests cannot be ' +
      `type-checked. Run \`npm install -D @playwright/test\`, then ${opts.retry}.`
    );
  }
  const shown = errors.slice(0, 5).map(formatDiagnostic);
  const more = errors.length > shown.length ? ` (+${errors.length - shown.length} more)` : '';
  return (
    `Generated tests failed validation${opts.afterRepair === true ? ' after one repair attempt' : ''}: ` +
    `${shown.join('; ')}${more}`
  );
}
