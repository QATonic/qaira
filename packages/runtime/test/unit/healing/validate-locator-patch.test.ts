import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { validateLocatorPatch } from '../../../src/healing/validate-locator-patch.js';
import { installPlaywrightTypeFixture } from '../../../src/test-helpers/generated-tests.js';

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'qaira-heal-validation-'));
  installPlaywrightTypeFixture(cwd);
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const source = (locator: string) => `import { test, expect } from '@playwright/test';
test('login', async ({ page }) => {
  await ${locator}.click();
  await expect(page).toHaveURL(/dashboard/);
});
`;

describe('validateLocatorPatch', () => {
  it('passes a type-safe locator replacement', async () => {
    const result = await validateLocatorPatch({
      cwd,
      testDir: 'tests',
      testFile: 'tests/login.spec.ts',
      beforeContents: source("page.getByTestId('old')"),
      afterContents: source("page.getByRole('button')"),
    });
    expect(result.status).toBe('passed');
    expect(result.diagnostics).toEqual([]);
    expect(result.compiler.performed).toBe(true);
  });

  it('heals a test that imports a configured project module', async () => {
    mkdirSync(path.join(cwd, 'tests', 'pages'), { recursive: true });
    writeFileSync(
      path.join(cwd, 'tests', 'pages', 'paths.ts'),
      "export const DASHBOARD = '/dashboard';\n",
    );
    const usesHelper = (locator: string) => `import { test, expect } from '@playwright/test';
import { DASHBOARD } from './pages/paths';
${source(locator).split('\n').slice(1).join('\n').replace('/dashboard/', 'new RegExp(DASHBOARD)')}`;
    const heal = (helpers?: string[]) =>
      validateLocatorPatch({
        cwd,
        testDir: 'tests',
        testFile: 'tests/login.spec.ts',
        beforeContents: usesHelper("page.getByTestId('old')"),
        afterContents: usesHelper("page.getByRole('button')"),
        ...(helpers !== undefined ? { helpers } : {}),
      });
    // Without the module in scope the import check fails before compiling, so
    // nothing can be compared and the heal is refused.
    expect((await heal()).status).toBe('failed');
    const result = await heal(['tests/pages/paths.ts']);
    expect(result.diagnostics).toEqual([]);
    expect(result.status).toBe('passed');
  });

  it('rejects a newly introduced type error', async () => {
    const result = await validateLocatorPatch({
      cwd,
      testDir: 'tests',
      testFile: 'tests/login.spec.ts',
      beforeContents: source("page.getByTestId('old')"),
      afterContents: source('page.goto(123)'),
    });
    expect(result.status).toBe('failed');
    expect(
      result.diagnostics.some((diagnostic) => diagnostic.code === 'qaira.validation.ts2345'),
    ).toBe(true);
  });

  it('does not reject an unchanged pre-existing finding', async () => {
    const weak = (locator: string) => `import { test } from '@playwright/test';
test('login', async ({ page }) => { await ${locator}.click(); });\n`;
    const result = await validateLocatorPatch({
      cwd,
      testDir: 'tests',
      testFile: 'tests/login.spec.ts',
      beforeContents: weak("page.getByTestId('old')"),
      afterContents: weak("page.getByRole('button')"),
    });
    expect(result.beforeDiagnosticCount).toBeGreaterThan(0);
    expect(result.status).toBe('passed');
    expect(result.diagnostics).toEqual([]);
  });

  it('fails closed when Playwright declarations are unavailable', async () => {
    const originalFileExists = ts.sys.fileExists;
    const fileExists = vi
      .spyOn(ts.sys, 'fileExists')
      .mockImplementation((name) =>
        /node_modules[/\\]@playwright[/\\]test(?:[/\\]|$)/u.test(name)
          ? false
          : originalFileExists(name),
      );
    try {
      const result = await validateLocatorPatch({
        cwd,
        testDir: 'tests',
        testFile: 'tests/login.spec.ts',
        beforeContents: source("page.getByTestId('old')"),
        afterContents: source("page.getByRole('button')"),
      });
      expect(result.status).toBe('failed');
      expect(result.diagnostics.some((item) => item.code === 'qaira.validation.ts2307')).toBe(true);
    } finally {
      fileExists.mockRestore();
    }
  });
});
