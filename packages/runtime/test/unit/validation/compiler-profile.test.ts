import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installPlaywrightTypeFixture } from '../../../src/test-helpers/generated-tests.js';
import { validateGeneratedTests } from '../../../src/validation/validate-generated-tests.js';

let cwd: string;
beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'qaira-compiler-profile-'));
  installPlaywrightTypeFixture(cwd);
  mkdirSync(path.join(cwd, 'tests'));
});
afterEach(() => rmSync(cwd, { recursive: true, force: true }));

const spec = `import { test, expect } from '@playwright/test';
test('observable behavior', async ({ page }) => {
  await page.goto('/'); await expect(page.getByRole('button')).toBeVisible();
});`;

describe('memory-efficient compiler profile preserves full-parser diagnostics', () => {
  it.each([
    [
      'DOM types',
      "const button: HTMLButtonElement = document.createElement('button'); button.disabled = true;",
      false,
    ],
    ['DOM type error', 'document.title = 123;', true],
    [
      'ES2022 types',
      'const values: Set<number> = new Set([1, 2]); const last = [...values].at(-1);',
      false,
    ],
    ['ES2022 type error', 'const value: number = new Map<string, string>().get("key");', true],
    [
      'documentation links',
      '/** @see {@link document.title}\n * @deprecated Use the button instead. */\nconst title: string = document.title;',
      false,
    ],
    [
      'documented generic error',
      '/** Identity. @param value Input. @returns Input unchanged. */\nfunction identity<T>(value: T): T { return value; }\nconst count: number = identity("wrong");',
      true,
    ],
    ['syntax error', '/** Documentation must not hide syntax errors. */\nconst broken = ;', true],
  ])('%s', async (_name, extra, hasError) => {
    const contents = `${spec}\n${extra}`;
    const name = path.join(cwd, 'tests/profile.spec.ts');
    writeFileSync(name, contents);
    const options: ts.CompilerOptions = {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      strict: true,
      noEmit: true,
      noCheck: false,
      skipLibCheck: true,
      types: [],
      esModuleInterop: true,
      forceConsistentCasingInFileNames: true,
    };
    // Independent reference: the previous full-documentation parser and eager parents.
    const host = ts.createCompilerHost(options, true);
    host.jsDocParsingMode = ts.JSDocParsingMode.ParseAll;
    const program = ts.createProgram({ rootNames: [name], options, host });
    const reference = ts.getPreEmitDiagnostics(program).map((diagnostic) => {
      const location = diagnostic.file?.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
      return {
        code: `qaira.validation.ts${diagnostic.code}`,
        severity: diagnostic.category === ts.DiagnosticCategory.Error ? 'error' : 'warning',
        message: ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
        ...(diagnostic.file
          ? { file: path.relative(cwd, diagnostic.file.fileName).replaceAll('\\', '/') }
          : {}),
        ...(location ? { line: location.line + 1, column: location.character + 1 } : {}),
      };
    });
    const result = await validateGeneratedTests({
      cwd,
      testDir: 'tests',
      files: [{ path: 'tests/profile.spec.ts', contents, kind: 'spec' }],
    });
    expect(result.compiler.performed).toBe(true);
    expect(
      result.diagnostics.filter((item) => item.code.startsWith('qaira.validation.ts')),
    ).toEqual(reference);
    expect(result.status).toBe(hasError ? 'failed' : 'passed');
  });
});
