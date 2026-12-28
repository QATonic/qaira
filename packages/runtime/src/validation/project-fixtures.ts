/**
 * Inspect the project's Playwright fixtures module (`testing.fixtures`) so
 * generated tests can use it. Type-only: the module is compiled with the
 * installed Playwright declarations and never executed. Its custom fixtures
 * are the arguments its `test` gives a test body beyond Playwright's own.
 */
import { lstatSync } from 'node:fs';
import path from 'node:path';
import type ts from 'typescript';
import { isPortableRelativePath } from '@qaira/shared';
import { safeDestination } from './paths.js';

export type ProjectFixtures = {
  /** Project-relative path of the module, forward slashes. */
  module: string;
  /** Fixtures the module's `test` adds to Playwright's, with their declared types. */
  fixtures: Array<{ name: string; type: string }>;
  /** Whether the module also exports `expect` (otherwise import it from @playwright/test). */
  exportsExpect: boolean;
};

export type InspectProjectFixturesResult =
  | { ok: true; fixtures: ProjectFixtures }
  | { ok: false; code: string; message: string };

const PROBE = '__qaira_fixtures_probe__.ts';

/**
 * Read the fixture names and types a project's fixtures module provides.
 *
 * @param opts.cwd Project root.
 * @param opts.fixtures Project-relative path of the module, e.g. `tests/fixtures.ts`.
 * @returns The fixtures, or why the module cannot be used.
 */
export async function inspectProjectFixtures(opts: {
  cwd: string;
  fixtures: string;
}): Promise<InspectProjectFixturesResult> {
  const fail = (code: string, message: string): InspectProjectFixturesResult => ({
    ok: false,
    code: `qaira.config.fixtures_${code}`,
    message,
  });
  const cwd = path.resolve(opts.cwd);
  const rel = opts.fixtures;
  let isFile = false;
  try {
    isFile = lstatSync(path.join(cwd, rel)).isFile();
  } catch {
    /* reported below */
  }
  if (
    !isPortableRelativePath(rel) ||
    !rel.endsWith('.ts') ||
    rel.endsWith('.d.ts') ||
    !safeDestination(cwd, rel) ||
    !isFile
  ) {
    return fail(
      'invalid',
      `testing.fixtures (${rel}) must name an existing .ts module inside the project (no symlinks).`,
    );
  }

  const { default: typescript } = await import('typescript');
  const probePath = path.join(cwd, PROBE);
  const specifier = `./${rel.replace(/\.ts$/u, '')}`;
  const probe = typescript.createSourceFile(
    probePath,
    `import { test as __base } from '@playwright/test';\nimport * as __project from '${specifier}';\n`,
    typescript.ScriptTarget.ES2022,
    true,
    typescript.ScriptKind.TS,
  );
  const options: ts.CompilerOptions = {
    target: typescript.ScriptTarget.ES2022,
    module: typescript.ModuleKind.ESNext,
    moduleResolution: typescript.ModuleResolutionKind.Bundler,
    noEmit: true,
    skipLibCheck: true,
    types: [],
    esModuleInterop: true,
  };
  const host = typescript.createCompilerHost(options);
  const key = (name: string): string => path.resolve(name).replaceAll('\\', '/').toLowerCase();
  const getSourceFile = host.getSourceFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  host.getCurrentDirectory = () => cwd;
  host.fileExists = (name) => key(name) === key(probePath) || fileExists(name);
  host.getSourceFile = (name, ...rest) =>
    key(name) === key(probePath) ? probe : getSourceFile(name, ...rest);
  host.writeFile = () => undefined;
  const program = typescript.createProgram({ rootNames: [probePath], options, host });
  const checker = program.getTypeChecker();

  const imported = (index: number): ts.Symbol | undefined => {
    const statement = probe.statements[index];
    if (statement === undefined || !typescript.isImportDeclaration(statement)) return undefined;
    const module = checker.getSymbolAtLocation(statement.moduleSpecifier);
    return module;
  };
  const playwright = imported(0);
  const project = imported(1);
  if (playwright === undefined) {
    return fail(
      'playwright_missing',
      'Install @playwright/test in the project: its types are needed to read the fixtures.',
    );
  }
  if (project === undefined) {
    return fail('unresolved', `${rel} could not be loaded as a TypeScript module.`);
  }
  const exportOf = (module: ts.Symbol, name: string): ts.Symbol | undefined => {
    const symbol = checker.getExportsOfModule(module).find((s) => s.name === name);
    if (symbol === undefined) return undefined;
    return symbol.flags & typescript.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  };
  // The arguments a test body receives from a `test` function.
  const bodyArgs = (symbol: ts.Symbol): Map<string, string> | null => {
    const type = checker.getTypeOfSymbolAtLocation(symbol, probe);
    for (const signature of type.getCallSignatures()) {
      const body = signature.getParameters().at(-1);
      if (body === undefined) continue;
      const bodyType = checker.getTypeOfSymbolAtLocation(body, probe);
      const args = bodyType.getCallSignatures()[0]?.getParameters()[0];
      if (args === undefined) continue;
      const argsType = checker.getTypeOfSymbolAtLocation(args, probe);
      return new Map(
        checker
          .getPropertiesOfType(argsType)
          .map((p) => [p.name, checker.typeToString(checker.getTypeOfSymbolAtLocation(p, probe))]),
      );
    }
    return null;
  };
  const baseTest = exportOf(playwright, 'test');
  const projectTest = exportOf(project, 'test');
  if (projectTest === undefined) {
    return fail(
      'no_test_export',
      `${rel} must export \`test\` (e.g. \`export const test = base.extend({ … })\`).`,
    );
  }
  const base = baseTest !== undefined ? bodyArgs(baseTest) : null;
  const own = bodyArgs(projectTest);
  if (own === null) {
    return fail(
      'not_playwright',
      `The \`test\` exported by ${rel} is not a Playwright test function.`,
    );
  }
  return {
    ok: true,
    fixtures: {
      module: rel,
      fixtures: [...own]
        .filter(([name]) => !(base?.has(name) ?? false))
        .map(([name, type]) => ({ name, type })),
      exportsExpect: exportOf(project, 'expect') !== undefined,
    },
  };
}
