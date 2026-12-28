/**
 * Inspect the project's helper modules (`testing.helpers`: page objects, data builders, API
 * clients) so generated tests reuse them instead of re-implementing them. Type-only: the
 * modules are compiled for their declarations and never executed.
 */
import path from 'node:path';
import type ts from 'typescript';
import { projectModule } from './paths.js';

export type ProjectHelper = {
  /** Project-relative path of the module, forward slashes. */
  module: string;
  /** One line per export: `class LoginPage(page: Page)`, `signIn(page: Page, user: User): Promise<void>`, … */
  exports: string[];
};

export type InspectProjectHelpersResult =
  | { ok: true; helpers: ProjectHelper[] }
  | { ok: false; code: string; message: string };

/** Bounds on what reaches the writer's prompt: helper signatures are project data. */
const MAX_EXPORTS = 30;
const MAX_MEMBERS = 15;
const MAX_LINE = 240;

/**
 * Read the exports of a project's helper modules from their types.
 *
 * @param opts.cwd Project root.
 * @param opts.helpers Project-relative module paths, e.g. `tests/pages/login-page.ts`.
 * @returns One summary per module, or why a module cannot be used.
 */
export async function inspectProjectHelpers(opts: {
  cwd: string;
  helpers: readonly string[];
}): Promise<InspectProjectHelpersResult> {
  const cwd = path.resolve(opts.cwd);
  const files: string[] = [];
  for (const rel of opts.helpers) {
    const file = projectModule(cwd, rel);
    if (file === undefined) {
      return {
        ok: false,
        code: 'qaira.config.helpers_invalid',
        message: `testing.helpers entry ${rel} must name an existing .ts module inside the project (no symlinks).`,
      };
    }
    files.push(file);
  }
  if (files.length === 0) return { ok: true, helpers: [] };

  const { default: typescript } = await import('typescript');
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
  host.getCurrentDirectory = () => cwd;
  const program = typescript.createProgram({ rootNames: files, options, host });
  const checker = program.getTypeChecker();
  const clip = (line: string): string =>
    line.length > MAX_LINE ? `${line.slice(0, MAX_LINE - 1)}…` : line;

  const helpers: ProjectHelper[] = [];
  for (const [index, file] of files.entries()) {
    const rel = opts.helpers[index]!;
    const source = program.getSourceFile(file);
    const module = source === undefined ? undefined : checker.getSymbolAtLocation(source);
    if (module === undefined) {
      // A module without imports or exports is a script, not something a test can import.
      return {
        ok: false,
        code: 'qaira.config.helpers_no_exports',
        message: `testing.helpers entry ${rel} has no exports to reuse.`,
      };
    }
    const lines: string[] = [];
    for (const exported of checker.getExportsOfModule(module).slice(0, MAX_EXPORTS)) {
      const symbol =
        exported.flags & typescript.SymbolFlags.Alias
          ? checker.getAliasedSymbol(exported)
          : exported;
      const name = exported.name;
      const line = describeExport(typescript, checker, symbol, name, source!);
      if (line !== undefined) lines.push(clip(line));
    }
    helpers.push({ module: rel, exports: lines });
  }
  return { ok: true, helpers };
}

/** A one-line summary of an export, or undefined for type-only exports. */
function describeExport(
  api: typeof ts,
  checker: ts.TypeChecker,
  symbol: ts.Symbol,
  name: string,
  at: ts.Node,
): string | undefined {
  const flags = symbol.flags;
  const signatures = (type: ts.Type, kind: ts.SignatureKind): string[] =>
    checker.getSignaturesOfType(type, kind).map((s) => checker.signatureToString(s));
  if (flags & api.SymbolFlags.Class) {
    const type = checker.getTypeOfSymbolAtLocation(symbol, at);
    const constructors = signatures(type, api.SignatureKind.Construct).map((s) =>
      s.replace(/:\s*[^:]+$/u, ''),
    );
    const instance = checker.getDeclaredTypeOfSymbol(symbol);
    const members = checker
      .getPropertiesOfType(instance)
      .filter((member) => isPublic(api, member) && !member.name.startsWith('#'))
      .slice(0, MAX_MEMBERS)
      .map((member) => {
        const memberType = checker.getTypeOfSymbolAtLocation(member, at);
        const call = signatures(memberType, api.SignatureKind.Call)[0];
        return call !== undefined
          ? `${member.name}${call}`
          : `${member.name}: ${checker.typeToString(memberType)}`;
      });
    const head = `class ${name}${constructors[0] ?? '()'}`;
    return members.length > 0 ? `${head} { ${members.join('; ')} }` : head;
  }
  if (flags & (api.SymbolFlags.Function | api.SymbolFlags.Variable)) {
    const type = checker.getTypeOfSymbolAtLocation(symbol, at);
    const call = signatures(type, api.SignatureKind.Call);
    if (flags & api.SymbolFlags.Function && call.length > 0) {
      return call.map((s) => `${name}${s}`).join(' | ');
    }
    return `${name}: ${checker.typeToString(type)}`;
  }
  return undefined;
}

/** Whether a class member is callable from a test: not private or protected. */
function isPublic(api: typeof ts, member: ts.Symbol): boolean {
  const declaration = member.valueDeclaration ?? member.declarations?.[0];
  if (declaration === undefined) return true;
  const modifiers = api.getCombinedModifierFlags(declaration as ts.Declaration);
  return (modifiers & (api.ModifierFlags.Private | api.ModifierFlags.Protected)) === 0;
}
