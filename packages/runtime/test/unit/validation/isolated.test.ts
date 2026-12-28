import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateInWorker, VALIDATION_LIMITS } from '../../../src/validation/isolated.js';
import { validateGeneratedTests } from '../../../src/validation/validate-generated-tests.js';
import type { ValidateGeneratedTestsOptions } from '../../../src/validation/types.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const stub = path.resolve(here, '../../fixtures/validation/workers/stub-worker.mjs');

const options = (mode: string, extra: Partial<ValidateGeneratedTestsOptions> = {}) => ({
  cwd: here,
  testDir: 'tests',
  files: [{ path: 'tests/a.spec.ts', contents: mode, kind: 'spec' as const }],
  ...extra,
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('validateInWorker', () => {
  it('returns the worker report and passes only cloneable inputs', async () => {
    const controller = new AbortController();
    const report = await validateInWorker(
      options('report', { helpers: ['tests/h.ts'], signal: controller.signal }),
      stub,
    );
    expect(report.status).toBe('passed');
    const sent = JSON.parse(report.diagnostics[0]!.message) as Record<string, unknown>;
    expect(sent).toEqual({
      cwd: here,
      testDir: 'tests',
      files: [{ path: 'tests/a.spec.ts', contents: 'report', kind: 'spec' }],
      helpers: ['tests/h.ts'],
    });
  });

  it('fails validation when the compiler exceeds its memory limit', async () => {
    const report = await validateInWorker(options('memory', { limits: { heapMb: 64 } }), stub);
    expect(report).toMatchObject({
      status: 'failed',
      compiler: { performed: false },
      diagnostics: [
        {
          code: 'qaira.validation.resource_limit',
          severity: 'error',
          message: expect.stringContaining('more than 64 MB'),
        },
      ],
    });
  }, 30_000);

  it('survives V8 aborting the worker instead of raising an out-of-memory error', async () => {
    const report = await validateInWorker(options('abort-memory'), stub);
    expect(report.diagnostics).toEqual([
      expect.objectContaining({
        code: 'qaira.validation.resource_limit',
        message: expect.stringContaining('memory limit'),
      }),
    ]);
  }, 30_000);

  it('keeps the heap limit when NODE_OPTIONS sets a larger one', async () => {
    vi.stubEnv('NODE_OPTIONS', '--max-old-space-size=4096');
    const report = await validateInWorker(options('memory', { limits: { heapMb: 64 } }), stub);
    expect(report.diagnostics[0]!.code).toBe('qaira.validation.resource_limit');
  }, 30_000);

  it("withholds Qaira's own credentials from the worker", async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-test');
    vi.stubEnv('QAIRA_TEST_MARKER', 'kept');
    const report = await validateInWorker(options('env'), stub);
    const env = JSON.parse(report.diagnostics[0]!.message) as Record<string, string>;
    expect(env['QAIRA_TEST_MARKER']).toBe('kept');
    expect(env['ANTHROPIC_API_KEY']).toBeUndefined();
  });

  it('fails validation when the compiler exceeds its time limit', async () => {
    const report = await validateInWorker(options('hang', { limits: { timeoutMs: 300 } }), stub);
    expect(report.diagnostics).toEqual([
      expect.objectContaining({
        code: 'qaira.validation.resource_limit',
        message: expect.stringContaining('time limit'),
      }),
    ]);
  });

  it('kills the worker and throws when cancelled', async () => {
    const controller = new AbortController();
    const pending = validateInWorker(options('hang', { signal: controller.signal }), stub);
    setTimeout(() => controller.abort(), 100);
    await expect(pending).rejects.toMatchObject({ code: 'qaira.validation.cancelled' });
    const aborted = new AbortController();
    aborted.abort();
    await expect(
      validateInWorker(options('report', { signal: aborted.signal }), stub),
    ).rejects.toMatchObject({ code: 'qaira.validation.cancelled' });
  });

  it('surfaces a worker error and a worker that exits without a report', async () => {
    await expect(validateInWorker(options('error'), stub)).rejects.toMatchObject({
      code: 'qaira.validation.stub',
      message: 'boom',
    });
    await expect(validateInWorker(options('exit'), stub)).rejects.toMatchObject({
      code: 'qaira.validation.worker_failed',
      message: expect.stringContaining('code 3'),
    });
    await expect(
      validateInWorker(options('report'), path.join(here, 'no-such-worker.mjs')),
    ).rejects.toMatchObject({ code: 'qaira.validation.worker_failed' });
  });

  it('uses the worker when one is given, with defaults well above the representative workload', async () => {
    expect(VALIDATION_LIMITS.heapMb).toBeGreaterThanOrEqual(512);
    const report = await validateGeneratedTests({ ...options('report'), workerScript: stub });
    expect(report.compiler.version).toBe('stub');
  });
});
