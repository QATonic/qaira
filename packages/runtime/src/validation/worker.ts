/**
 * Child-process entry for generated-test validation. The parent forks it with a heap limit and
 * a wall-clock deadline and sends the validation options as one IPC message; this file only runs
 * the in-process validation and sends back the report or the error. Built as its own bundle
 * entry (`dist/validation/worker.js`) so loading it never starts the CLI.
 */
import { validateGeneratedTestsInProcess } from './validate-generated-tests.js';
import type { ValidateGeneratedTestsOptions } from './types.js';

/** Reply to the parent, then let go of the channel so the process can end. */
function reply(message: Record<string, unknown>): void {
  // The perf gate adds this process's memory to the CLI's; the parent ignores it.
  const peakRssKb = process.resourceUsage().maxRSS;
  process.send?.({ ...message, peakRssKb }, () => process.exit(0));
}

if (process.send !== undefined) {
  // The CLI is gone (killed, crashed): nobody is left to read a report.
  process.once('disconnect', () => process.exit(0));
  process.once('message', async (opts: ValidateGeneratedTestsOptions) => {
    try {
      reply({ ok: true, report: await validateGeneratedTestsInProcess(opts) });
    } catch (error) {
      const { code, message } = error as { code?: unknown; message?: unknown };
      reply({
        ok: false,
        error: {
          code: typeof code === 'string' ? code : 'qaira.validation.worker_failed',
          message: typeof message === 'string' ? message : String(error),
        },
      });
    }
  });
}
