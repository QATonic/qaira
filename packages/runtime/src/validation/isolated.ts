/**
 * Resource-isolated validation: the compiler runs in a child process with its own heap limit
 * and a wall-clock deadline, so an adversarial or enormous batch (or project type graph) fails
 * validation instead of exhausting the CLI's memory or hanging the workflow.
 *
 * A process, not a worker thread: V8 can answer a thread's heap limit by aborting the whole
 * process ("FATAL ERROR: LocalHeap: allocation failed", when a background thread allocates)
 * instead of raising ERR_WORKER_OUT_OF_MEMORY, which would take the CLI down with it.
 */
import { fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { QairaError } from '@qaira/shared';
import { capturedChildEnv } from '../internal/child-env.js';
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
 * How V8 reports a fatal allocation failure before it aborts. The exit status differs by
 * platform and cause (SIGABRT, SIGTRAP, 134, 0x80000003), so the text is the reliable sign.
 */
const OUT_OF_MEMORY =
  /FATAL ERROR: .*(?:allocation failed|out of memory)|Fatal process out of memory/iu;

/** Enough of the worker's stderr for V8's report and its native stack. */
const MAX_STDERR_CHARS = 64 * 1024;

/**
 * Run validation in a child process under memory and time limits.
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
  const input = {
    cwd: opts.cwd,
    testDir: opts.testDir,
    files: opts.files.map((file) => ({ ...file })),
    ...(opts.fixtures !== undefined ? { fixtures: opts.fixtures } : {}),
    ...(opts.helpers !== undefined ? { helpers: [...opts.helpers] } : {}),
  };

  // execArgv replaces the parent's Node flags, and wins over a heap size in NODE_OPTIONS.
  const worker = fork(script, [], {
    execArgv: [`--max-old-space-size=${heapMb}`],
    env: capturedChildEnv(),
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  });
  return new Promise<GeneratedTestValidation>((resolve, reject) => {
    let settled = false;
    const finish = (outcome: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      // SIGKILL: a synchronous compile never gets to handle a softer signal.
      worker.kill('SIGKILL');
      outcome();
    };
    const failed = (message: string, cause?: unknown): void =>
      finish(() =>
        reject(new QairaError({ code: 'qaira.validation.worker_failed', message, cause })),
      );
    let stderr = '';
    worker.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
      if (stderr.length < MAX_STDERR_CHARS) stderr += chunk;
    });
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
    worker.on('error', (error) => failed(`Validation worker failed: ${error.message}`, error));
    // 'close', not 'exit': V8's report must have been read from stderr by then.
    worker.on('close', (code, signal) => {
      if (OUT_OF_MEMORY.test(stderr)) {
        finish(() =>
          resolve(
            limited(
              `Validation stopped: the compiler needed more than ${heapMb} MB, its memory ` +
                'limit. Reduce the generated batch or the project types it pulls in.',
            ),
          ),
        );
        return;
      }
      failed(`Validation worker exited (${signal ?? `code ${code}`}) without a report.`);
    });
    // A worker that dies while starting closes the channel; 'close' reports why.
    worker.send(input, () => undefined);
  });
}
