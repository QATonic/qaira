/**
 * Keep known, non-actionable Node warning noise off CLI stderr while
 * preserving every other warning in Node's conventional format.
 *
 * This helper intentionally lives in the CLI package. Importing it from the
 * runtime package would load the runtime bundle before Commander can render
 * lightweight help and version output.
 */
const SUPPRESSED_WARNING_CODES = new Set(['DEP0190', 'DEP0040']);

/**
 * Node 22.13+ flags `node:sqlite` as experimental on first load; Qaira stores
 * its audit log there and the warning is not actionable for users (defect 5).
 * Matched by name AND message so every other experimental warning still prints.
 */
const SQLITE_EXPERIMENTAL = /^SQLite is an experimental feature\b/;

type NodeWarning = Pick<Error, 'name' | 'message'> & { code?: string; stack?: string };

export function shouldSuppressWarning(warning: NodeWarning): boolean {
  if (warning.code !== undefined && SUPPRESSED_WARNING_CODES.has(warning.code)) return true;
  return warning.name === 'ExperimentalWarning' && SQLITE_EXPERIMENTAL.test(warning.message);
}

/**
 * Render a warning the way Node's default handler does: one line, with the
 * stack only when the user asked for it (`--trace-warnings`).
 */
export function formatWarning(warning: NodeWarning, pid: number, trace: boolean): string {
  if (trace && warning.stack !== undefined) return `(node:${pid}) ${warning.stack}\n`;
  return `(node:${pid}) ${warning.name}: ${warning.message}\n`;
}

let filterInstalled = false;

export function installDeprecationWarningFilter(): void {
  if (filterInstalled) return;
  filterInstalled = true;

  process.removeAllListeners('warning');
  process.on('warning', (warning: Error & { code?: string }) => {
    if (shouldSuppressWarning(warning)) return;
    // `traceProcessWarnings` mirrors --trace-warnings (missing from @types/node).
    const trace = (process as { traceProcessWarnings?: boolean }).traceProcessWarnings === true;
    process.stderr.write(formatWarning(warning, process.pid, trace));
  });
}
