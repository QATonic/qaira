import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { inspectProjectHelpers } from '../../../src/validation/project-helpers.js';
import { validateGeneratedTests } from '../../../src/validation/validate-generated-tests.js';
import { declarations } from '../../fixtures/validation/playwright-types.js';

const LOGIN_PAGE = `import type { Page } from '@playwright/test';
export class LoginPage {
  private readonly secret = 'x';
  constructor(private readonly page: Page) {}
  async signIn(user: string, password: string): Promise<void> {
    await this.page.goto('/login');
    void user;
    void password;
  }
  heading() {
    return this.page.getByRole('heading');
  }
}
export function testUser(role: 'admin' | 'viewer') {
  return { name: role, password: 'pw' };
}
export const BASE_PATH = '/app';
export type Role = 'admin' | 'viewer';
// Not judged by the strict profile: helpers may be written for looser settings.
export function loose(value) { return value; }
`;

const SPEC = (specifier: string): string => `import { test, expect } from '@playwright/test';
import { LoginPage, testUser } from '${specifier}';
test('admin signs in', async ({ page }) => {
  const user = testUser('admin');
  await new LoginPage(page).signIn(user.name, user.password);
  await expect(page.getByRole('heading')).toBeVisible();
});`;

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'qaira-helpers-'));
  const moduleDir = path.join(cwd, 'node_modules', '@playwright', 'test');
  mkdirSync(moduleDir, { recursive: true });
  writeFileSync(
    path.join(moduleDir, 'package.json'),
    JSON.stringify({ name: '@playwright/test', types: 'index.d.ts', main: 'index.js' }),
  );
  writeFileSync(path.join(moduleDir, 'index.d.ts'), declarations);
  writeFileSync(path.join(moduleDir, 'index.js'), 'throw new Error("never executed");');
  mkdirSync(path.join(cwd, 'tests', 'pages'), { recursive: true });
  writeFileSync(path.join(cwd, 'tests', 'pages', 'login-page.ts'), LOGIN_PAGE);
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true });
});

const validate = (specifier: string, helpers?: readonly string[]) =>
  validateGeneratedTests({
    cwd,
    testDir: 'tests',
    files: [{ path: 'tests/admin/sign-in.spec.ts', contents: SPEC(specifier), kind: 'spec' }],
    ...(helpers !== undefined ? { helpers } : {}),
  });

describe('inspectProjectHelpers', () => {
  it('summarises the runtime exports from their types, without private members', async () => {
    const result = await inspectProjectHelpers({ cwd, helpers: ['tests/pages/login-page.ts'] });
    expect(result.ok).toBe(true);
    const [helper] = result.ok ? result.helpers : [];
    expect(helper?.module).toBe('tests/pages/login-page.ts');
    const lines = helper?.exports ?? [];
    expect(lines.find((l) => l.startsWith('class LoginPage'))).toMatch(
      /^class LoginPage\(page: Page\) \{ signIn\(user: string, password: string\): Promise<void>; heading\(\): .+ \}$/u,
    );
    expect(lines.join('\n')).not.toContain('secret');
    expect(lines).toContain(
      `testUser(role: "admin" | "viewer"): { name: "admin" | "viewer"; password: string; }`,
    );
    expect(lines).toContain('BASE_PATH: "/app"');
    // Type-only exports are not listed.
    expect(lines.some((l) => l.startsWith('Role'))).toBe(false);
  });

  it('explains a module that cannot be used', async () => {
    writeFileSync(path.join(cwd, 'tests', 'script.ts'), 'const x = 1;\n');
    const code = async (rel: string): Promise<string | undefined> => {
      const result = await inspectProjectHelpers({ cwd, helpers: [rel] });
      return result.ok ? undefined : result.code;
    };
    expect(await code('tests/missing.ts')).toBe('qaira.config.helpers_invalid');
    expect(await code('../outside.ts')).toBe('qaira.config.helpers_invalid');
    expect(await code('tests/script.ts')).toBe('qaira.config.helpers_no_exports');
  });
});

describe('validateGeneratedTests with project helpers', () => {
  it('accepts a spec that imports a configured helper, and judges only generated code', async () => {
    const result = await validate('../pages/login-page', ['tests/pages/login-page.ts']);
    expect(result.diagnostics).toEqual([]);
    expect(result.status).toBe('passed');
  });

  it('refuses the import when the module is not configured', async () => {
    const result = await validate('../pages/login-page');
    expect(result.diagnostics.map((d) => d.code)).toContain('qaira.validation.unsupported_import');
  });

  it('reports a wrong call into a helper as a compiler error in the spec', async () => {
    const result = await validateGeneratedTests({
      cwd,
      testDir: 'tests',
      files: [
        {
          path: 'tests/admin/sign-in.spec.ts',
          contents: SPEC('../pages/login-page').replace("testUser('admin')", "testUser('owner')"),
          kind: 'spec',
        },
      ],
      helpers: ['tests/pages/login-page.ts'],
    });
    expect(result.status).toBe('failed');
    expect(result.diagnostics[0]).toMatchObject({ file: 'tests/admin/sign-in.spec.ts' });
  });

  it('rejects a helper path outside the project or missing', async () => {
    for (const helper of ['../login-page.ts', 'tests/pages/missing.ts']) {
      const result = await validate('../pages/login-page', [helper]);
      expect(result.status).toBe('failed');
      expect(result.diagnostics.map((d) => d.code)).toContain('qaira.validation.input_invalid');
    }
  });
});

describe('validateGeneratedTests with tsconfig path aliases', () => {
  const tsconfig = (dir: string, config: unknown): void => {
    writeFileSync(path.join(cwd, dir, 'tsconfig.json'), JSON.stringify(config));
  };

  it('resolves a project alias to a configured helper', async () => {
    tsconfig('.', { compilerOptions: { baseUrl: '.', paths: { '@pages/*': ['tests/pages/*'] } } });
    const result = await validate('@pages/login-page', ['tests/pages/login-page.ts']);
    expect(result.diagnostics).toEqual([]);
  });

  it('follows extends and prefers the tsconfig in testDir', async () => {
    tsconfig('.', { compilerOptions: { paths: { '@wrong/*': ['nowhere/*'] } } });
    writeFileSync(
      path.join(cwd, 'tsconfig.base.json'),
      JSON.stringify({ compilerOptions: { paths: { '@pages/*': ['./tests/pages/*'] } } }),
    );
    tsconfig('tests', { extends: '../tsconfig.base.json' });
    const result = await validate('@pages/login-page', ['tests/pages/login-page.ts']);
    expect(result.diagnostics).toEqual([]);
  });

  it('still refuses an alias to a module that is not configured', async () => {
    tsconfig('.', { compilerOptions: { baseUrl: '.', paths: { '@pages/*': ['tests/pages/*'] } } });
    const result = await validate('@pages/login-page');
    expect(result.diagnostics.map((d) => d.code)).toContain('qaira.validation.unsupported_import');
  });

  it('keeps the strict profile whatever the tsconfig says', async () => {
    tsconfig('.', {
      compilerOptions: {
        strict: false,
        noImplicitAny: false,
        paths: { '@pages/*': ['./tests/pages/*'] },
      },
    });
    const result = await validateGeneratedTests({
      cwd,
      testDir: 'tests',
      files: [
        {
          path: 'tests/admin/sign-in.spec.ts',
          contents: `${SPEC('@pages/login-page')}\nfunction untyped(value) { return value; }\nvoid untyped;\n`,
          kind: 'spec',
        },
      ],
      helpers: ['tests/pages/login-page.ts'],
    });
    expect(result.diagnostics.map((d) => d.code)).toContain('qaira.validation.ts7006');
  });

  it('ignores an unreadable tsconfig', async () => {
    writeFileSync(path.join(cwd, 'tsconfig.json'), '{ not json');
    const result = await validate('../pages/login-page', ['tests/pages/login-page.ts']);
    expect(result.status).toBe('passed');
  });
});
