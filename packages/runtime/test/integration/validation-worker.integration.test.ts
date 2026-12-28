/**
 * Integration: generated-test validation in the built worker process (dist/validation/worker.js,
 * produced by `pnpm build`, which CI runs before tests). The real compiler runs under the
 * worker's memory and time limits.
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { validateGeneratedTests } from '../../src/validation/validate-generated-tests.js';
import { installPlaywrightTypeFixture } from '../../src/test-helpers/generated-tests.js';

const worker = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../dist/validation/worker.js',
);

const spec = (body: string): string => `import { test, expect } from '@playwright/test';
test('login', async ({ page }) => {
  ${body}
  await expect(page.getByRole('button')).toBeVisible();
});`;

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'qaira-worker-'));
  installPlaywrightTypeFixture(cwd);
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const validate = (contents: string, limits?: { heapMb?: number; timeoutMs?: number }) =>
  validateGeneratedTests({
    cwd,
    testDir: 'tests',
    files: [{ path: 'tests/login.spec.ts', contents, kind: 'spec' }],
    workerScript: worker,
    ...(limits !== undefined ? { limits } : {}),
  });

describe('integration: validation worker', () => {
  it('is built', () => {
    expect(existsSync(worker)).toBe(true);
  });

  it('compiles a valid batch and reports a type error, as in-process validation does', async () => {
    const ok = await validate(spec("await page.goto('/login');"));
    expect(ok).toMatchObject({ status: 'passed', compiler: { performed: true } });
    const bad = await validate(spec('await page.goto(123);'));
    expect(bad.status).toBe('failed');
    expect(bad.diagnostics.map((d) => d.code)).toContain('qaira.validation.ts2345');
  }, 60_000);

  it('stops the real compiler at its memory limit', async () => {
    const report = await validate(spec("await page.goto('/login');"), { heapMb: 8 });
    expect(report.diagnostics).toEqual([
      expect.objectContaining({ code: 'qaira.validation.resource_limit' }),
    ]);
  }, 60_000);
});
