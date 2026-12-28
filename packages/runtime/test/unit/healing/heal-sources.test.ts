/**
 * Live test H4: Qaira generates page objects by default, but `fix` could
 * only patch the spec — a locator defined in `LoginPage.po.ts` was "not
 * found". Healing now reads the spec and the files it imports, shows them
 * to heal.locator, and patches the file that holds the locator.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { healSourceFiles, locatorSourceFile } from '../../../src/healing/heal-sources.js';

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'qaira-heal-src-'));
  mkdirSync(path.join(cwd, 'tests', 'pages'), { recursive: true });
  writeFileSync(
    path.join(cwd, 'tests', 'login.spec.ts'),
    "import { test, expect } from '@playwright/test';\n" +
      "import { LoginPage } from './pages/LoginPage.po';\n" +
      "test('S1', async ({ page }) => { const p = new LoginPage(page); await p.submit.click(); });\n",
  );
  writeFileSync(
    path.join(cwd, 'tests', 'pages', 'LoginPage.po.ts'),
    "import type { Page, Locator } from '@playwright/test';\n" +
      "import { Base } from './Base';\n" +
      'export class LoginPage extends Base {\n' +
      '  readonly submit: Locator;\n' +
      "  constructor(page: Page) { super(page); this.submit = page.getByTestId('login-btn'); }\n" +
      '}\n',
  );
  writeFileSync(
    path.join(cwd, 'tests', 'pages', 'Base.ts'),
    'export class Base { constructor(readonly page: unknown) {} }\n',
  );
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

describe('healSourceFiles', () => {
  it('returns the spec first, then the files it imports by relative path', () => {
    const files = healSourceFiles(cwd, 'tests/login.spec.ts');
    expect(files.map((f) => f.path)).toEqual([
      'tests/login.spec.ts',
      'tests/pages/LoginPage.po.ts',
      'tests/pages/Base.ts',
    ]);
    expect(files[1]?.contents).toContain("getByTestId('login-btn')");
  });

  it('ignores package imports and missing files', () => {
    writeFileSync(
      path.join(cwd, 'tests', 'other.spec.ts'),
      "import { test } from '@playwright/test';\nimport { x } from './missing';\n",
    );
    expect(healSourceFiles(cwd, 'tests/other.spec.ts').map((f) => f.path)).toEqual([
      'tests/other.spec.ts',
    ]);
  });
});

describe('locatorSourceFile', () => {
  it('names the file that holds the locator exactly once', () => {
    const files = healSourceFiles(cwd, 'tests/login.spec.ts');
    expect(locatorSourceFile(files, "page.getByTestId('login-btn')")).toBe(
      'tests/pages/LoginPage.po.ts',
    );
    expect(locatorSourceFile(files, "page.getByTestId('nope')")).toBeNull();
  });

  it('prefers the spec when both contain it', () => {
    const files = [
      { path: 'tests/a.spec.ts', contents: "page.getByTestId('x')" },
      { path: 'tests/a.po.ts', contents: "page.getByTestId('x')" },
    ];
    expect(locatorSourceFile(files, "page.getByTestId('x')")).toBe('tests/a.spec.ts');
  });
});
