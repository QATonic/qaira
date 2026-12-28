/**
 * Resource-isolated validation: the compiler runs in a worker thread with its own heap limit
 * and a wall-clock deadline, so an adversarial or enormous batch (or project type graph) fails
 * validation instead of exhausting the CLI's memory or hanging the workflow.
 */
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { QairaError } from '@qaira/shared';
import type { GeneratedTestValidation, ValidateGeneratedTestsOptions } from './types.js';

/** Defaults: well above the representative workload (about 200 MB peak RSS, a few seconds). */
export const VALIDATION_LIMITS = { heapMb: 1024, timeoutMs: 120_000 } as const;

/**
 * Locate the built worker entry. Bundled runtime and CLI code live in `dist/`, with the worker
 * at `dist/validation/worker.js`. Running from source (vitest) has no built worker, and
 * validation then runs in-process.
 */
export function validationWorkerPath(): string | undefined {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    path.resolve(here, 'validation', 'worker.js'),
    path.resolve(here, 'worker.js'),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/** The installed compiler's version, read without loading the compiler. */
function compilerVersion(): string {
  try {
    const require = createRequire(import.meta.url);
    return (require('typescript/package.json') as { version: string }).version;
  } catch {
    return 'unknown';
  }
}

type WorkerReply =
  | { ok: true; report: GeneratedTestValidation }
  | { ok: false; error: { code: string; message: string } };

/**
 * Run validation in a worker thread under memory and time limits.
 *
 * @param opts Validation options; the signal stays here and terminates the worker.
 * @param script The worker entry (`validationWorkerPath()`, or a test stub).
 * @returns The worker's report, or a failed report with a `resource_limit` error when a limit
 *   stopped it. Throws `qaira.validation.cancelled` when the signal aborts.
 */
export async function validateInWorker(
  opts: ValidateGeneratedTestsOptions,
  script: string,
): Promise<GeneratedTestValidation> {
  const heapMb = opts.limits?.heapMb ?? VALIDATION_LIMITS.heapMb;
  const timeoutMs = opts.limits?.timeoutMs ?? VALIDATION_LIMITS.timeoutMs;
  const cancelled = (): QairaError =>
    new QairaError({
      code: 'qaira.validation.cancelled',
      message: 'Generated-test validation was cancelled.',
    });
  if (opts.signal?.aborted) throw cancelled();
  const limited = (message: string): GeneratedTestValidation => ({
    profile: 'playwright-strict-v1',
    status: 'failed',
    compiler: { performed: false, version: compilerVersion() },
    diagnostics: [{ code: 'qaira.validation.resource_limit', severity: 'error', message }],
  });
  const workerData = {
    cwd: opts.cwd,
    testDir: opts.testDir,
    files: opts.files.map((file) => ({ ...file })),
    ...(opts.fixtures !== undefined ? { fixtures: opts.fixtures } : {}),
    ...(opts.helpers !== undefined ? { helpers: [...opts.helpers] } : {}),
  };

  const worker = new Worker(script, {
    workerData,
    resourceLimits: { maxOldGenerationSizeMb: heapMb },
    stdout: true,
    stderr: true,
  });
  return new Promise<GeneratedTestValidation>((resolve, reject) => {
    let settled = false;
    const finish = (outcome: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      void worker.terminate();
      outcome();
    };
    const timer = setTimeout(() => {
      finish(() =>
        resolve(
          limited(
            `Validation stopped after ${Math.round(timeoutMs / 1000)} s, its time limit. ` +
              'Reduce the generated batch or the project types it pulls in.',
          ),
        ),
      );
    }, timeoutMs);
    const onAbort = (): void => finish(() => reject(cancelled()));
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    worker.on('message', (reply: WorkerReply) => {
      finish(() =>
        reply.ok
          ? resolve(reply.report)
          : reject(new QairaError({ code: reply.error.code, message: reply.error.message })),
      );
    });
    worker.on('error', (error: Error & { code?: string }) => {
      finish(() =>
        error.code === 'ERR_WORKER_OUT_OF_MEMORY'
          ? resolve(
              limited(
                `Validation stopped: the compiler needed more than ${heapMb} MB, its memory ` +
                  'limit. Reduce the generated batch or the project types it pulls in.',
              ),
            )
          : reject(
              new QairaError({
                code: 'qaira.validation.worker_failed',
                message: `Validation worker failed: ${error.message}`,
                cause: error,
              }),
            ),
      );
    });
    worker.on('exit', (code) => {
      finish(() =>
        reject(
          new QairaError({
            code: 'qaira.validation.worker_failed',
            message: `Validation worker exited (code ${code}) without a report.`,
          }),
        ),
      );
    });
  });
}
