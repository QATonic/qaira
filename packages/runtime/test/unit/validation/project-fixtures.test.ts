import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inspectProjectFixtures } from '../../../src/validation/project-fixtures.js';
import { validateGeneratedTests } from '../../../src/validation/validate-generated-tests.js';
import { declarations } from '../../fixtures/validation/playwright-types.js';

// The shared declarations plus a typed `test.extend`, as Playwright's TestType has.
const extendable = declarations.replace(
  'interface Test {',
  `interface Extended<T> {
  (title: string, body: (args: { page: Page; request: Request } & T) => unknown): void;
  describe: Extended<T>;
}
interface Test {
  extend<T>(fixtures: { [K in keyof T]: unknown }): Extended<T>;`,
);

const FIXTURES = `import { test as base, expect } from '@playwright/test';
type Page = Parameters<Parameters<typeof base>[1]>[0]['page'];
export const test = base.extend<{ loggedInPage: Page; adminName: string }>({
  loggedInPage: undefined,
  adminName: 'admin',
});
export { expect };
`;

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'qaira-fixtures-'));
  const moduleDir = path.join(cwd, 'node_modules', '@playwright', 'test');
  mkdirSync(moduleDir, { recursive: true });
  writeFileSync(
    path.join(moduleDir, 'package.json'),
    JSON.stringify({ name: '@playwright/test', types: 'index.d.ts', main: 'index.js' }),
  );
  writeFileSync(path.join(moduleDir, 'index.d.ts'), extendable);
  writeFileSync(path.join(moduleDir, 'index.js'), 'throw new Error("never executed");');
  mkdirSync(path.join(cwd, 'tests'), { recursive: true });
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

const writeFixtures = (contents = FIXTURES, rel = 'tests/fixtures.ts'): void => {
  writeFileSync(path.join(cwd, rel), contents);
};

describe('inspectProjectFixtures', () => {
  it('lists the fixtures the project adds to Playwright', async () => {
    writeFixtures();
    const result = await inspectProjectFixtures({ cwd, fixtures: 'tests/fixtures.ts' });
    expect(result).toEqual({
      ok: true,
      fixtures: {
        module: 'tests/fixtures.ts',
        fixtures: [
          { name: 'loggedInPage', type: 'Page' },
          { name: 'adminName', type: 'string' },
        ],
        exportsExpect: true,
      },
    });
  });

  it('explains a module that cannot be used', async () => {
    const code = async (rel: string): Promise<string | undefined> => {
      const result = await inspectProjectFixtures({ cwd, fixtures: rel });
      return result.ok ? undefined : result.code;
    };
    expect(await code('tests/missing.ts')).toBe('qaira.config.fixtures_invalid');
    expect(await code('../outside.ts')).toBe('qaira.config.fixtures_invalid');
    writeFixtures('export const helper = 1;\n', 'tests/no-test.ts');
    expect(await code('tests/no-test.ts')).toBe('qaira.config.fixtures_no_test_export');
    writeFixtures('export const test = 1;\n', 'tests/not-pw.ts');
    expect(await code('tests/not-pw.ts')).toBe('qaira.config.fixtures_not_playwright');
  });
});

describe('validateGeneratedTests with project fixtures', () => {
  const spec = `import { test, expect } from '../fixtures';
test('admin sees the dashboard', async ({ loggedInPage, adminName }) => {
  await loggedInPage.goto('/dashboard');
  await expect(loggedInPage.getByRole('heading', { name: adminName })).toBeVisible();
});`;
  const validate = (fixtures?: string) =>
    validateGeneratedTests({
      cwd,
      testDir: 'tests',
      files: [{ path: 'tests/admin/dashboard.spec.ts', contents: spec, kind: 'spec' }],
      ...(fixtures !== undefined ? { fixtures } : {}),
    });

  it('accepts tests that import the configured fixtures module', async () => {
    writeFixtures();
    const result = await validate('tests/fixtures.ts');
    expect(result.diagnostics).toEqual([]);
    expect(result.status).toBe('passed');
  });

  it('still refuses the import when no fixtures module is configured', async () => {
    writeFixtures();
    const result = await validate();
    expect(result.diagnostics.map((d) => d.code)).toContain('qaira.validation.unsupported_import');
  });

  it('does not judge the fixtures module by the strict profile', async () => {
    writeFixtures(`${FIXTURES}export function loose(value) { return value; }\n`);
    const result = await validate('tests/fixtures.ts');
    expect(result.status).toBe('passed');
  });

  it('rejects a fixtures path outside the project or missing', async () => {
    for (const fixtures of ['../fixtures.ts', 'tests/missing.ts']) {
      const result = await validate(fixtures);
      expect(result.status).toBe('failed');
      expect(result.diagnostics.map((d) => d.code)).toContain('qaira.validation.input_invalid');
    }
  });
});
