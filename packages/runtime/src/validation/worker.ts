/**
 * Worker-thread entry for generated-test validation. The parent starts it with the validation
 * options as `workerData`, a heap limit and a wall-clock deadline; this file only runs the
 * in-process validation and posts back the report or the error. Built as its own bundle entry
 * (`dist/validation/worker.js`) so loading it never starts the CLI.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { validateGeneratedTestsInProcess } from './validate-generated-tests.js';
import type { ValidateGeneratedTestsOptions } from './types.js';

if (parentPort !== null) {
  try {
    const report = await validateGeneratedTestsInProcess(
      workerData as ValidateGeneratedTestsOptions,
    );
    parentPort.postMessage({ ok: true, report });
  } catch (error) {
    const { code, message } = error as { code?: unknown; message?: unknown };
    parentPort.postMessage({
      ok: false,
      error: {
        code: typeof code === 'string' ? code : 'qaira.validation.worker_failed',
        message: typeof message === 'string' ? message : String(error),
      },
    });
  }
}
