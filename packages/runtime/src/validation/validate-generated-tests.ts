import path from 'node:path';
import type ts from 'typescript';
import { QairaError } from '@qaira/shared';
import { checkGeneratedExfiltration } from './exfiltration-checks.js';
import { validateInWorker, validationWorkerPath } from './isolated.js';
import { validateGeneratedPaths } from './paths.js';
import {
  checkGeneratedImports,
  checkGeneratedTestQuality,
  type ImportScope,
} from './static-checks.js';
import type {
  GeneratedTestDiagnostic,
  GeneratedTestValidation,
  ValidateGeneratedTestsOptions,
} from './types.js';

/**
 * Validate a proposed batch with the compiler in a worker thread under memory and time limits
 * (see `validateGeneratedTestsInProcess` for the profile). A limit that stops the compiler
 * fails the report with `qaira.validation.resource_limit`; cancellation terminates the worker.
 * Without a built worker (running from source) validation runs in-process.
 * @param opts Consumer root, allowed test directory, proposed files and optional cancellation.
 * @returns Syntax, semantic and static-policy findings with one-based locations.
 */
export async function validateGeneratedTests(
  opts: ValidateGeneratedTestsOptions,
): Promise<GeneratedTestValidation> {
  const script = opts.workerScript ?? validationWorkerPath();
  return script === undefined
    ? validateGeneratedTestsInProcess(opts)
    : validateInWorker(opts, script);
}

/**
 * Compile a virtual batch against installed Playwright types, without writing or executing code.
 * The fixed v1 profile ignores Playwright config/plugins and every tsconfig option except the
 * import aliases (`baseUrl`, `paths`). Callers
 * must inspect status; this engine does not publish files or change a workflow's status.
 * @param opts Consumer root, allowed test directory, proposed files and optional cancellation.
 * @returns Syntax, semantic and initial static-policy findings with one-based locations.
 */
export async function validateGeneratedTestsInProcess(
  opts: ValidateGeneratedTestsOptions,
): Promise<GeneratedTestValidation> {
  const cancelled = (): void => {
    if (opts.signal?.aborted) {
      throw new QairaError({
        code: 'qaira.validation.cancelled',
        message: 'Generated-test validation was cancelled.',
      });
    }
  };
  cancelled();
  // Keep the compiler off command startup paths and never load consumer JS modules.
  const { default: typescript } = await import('typescript');
  const { cwd, diagnostics, fixtures, helpers } = validateGeneratedPaths(opts);
  let performed = false;
  const result = (): GeneratedTestValidation => ({
    profile: 'playwright-strict-v1',
    status: diagnostics.some((item) => item.severity === 'error') ? 'failed' : 'passed',
    compiler: { performed, version: typescript.version },
    diagnostics,
  });
  if (diagnostics.length > 0) return result();
  const key = (name: string): string => path.resolve(name).replaceAll('\\', '/');
  const sources = new Map(
    opts.files.map((file) => [
      key(path.join(cwd, file.path)),
      typescript.createSourceFile(
        path.join(cwd, file.path),
        file.contents,
        {
          languageVersion: typescript.ScriptTarget.ES2022,
          jsDocParsingMode: typescript.JSDocParsingMode.ParseForTypeErrors,
        },
        true,
        typescript.ScriptKind.TS,
      ),
    ]),
  );
  // Playwright always runs on Node, so `process.env` must type-check (live test:
  // `baseURL: process.env.BASE_URL ?? '…'` failed with "Cannot find name
  // 'process'"). Use the project's @types/node when it has one; otherwise
  // declare `process.env` alone — other Node globals stay unavailable.
  const nodeTypes = hasNodeTypes(typescript, cwd);
  const envShim = typescript.createSourceFile(
    path.join(cwd, '__qaira_process_env__.d.ts'),
    'declare const process: { readonly env: { readonly [name: string]: string | undefined } };\n',
    typescript.ScriptTarget.ES2022,
    true,
    typescript.ScriptKind.TS,
  );
  const options: ts.CompilerOptions = {
    target: typescript.ScriptTarget.ES2022,
    module: typescript.ModuleKind.ESNext,
    moduleResolution: typescript.ModuleResolutionKind.Bundler,
    strict: true,
    noEmit: true,
    noCheck: false,
    skipLibCheck: true,
    types: nodeTypes ? ['node'] : [],
    esModuleInterop: true,
    forceConsistentCasingInFileNames: true,
    // Only the project's import aliases are taken from its tsconfig; every other
    // option stays this strict profile's own.
    ...projectPathAliases(typescript, cwd, opts.testDir),
  };
  const host = typescript.createCompilerHost(options);
  // Match tsc's type-error-preserving mode: documentation ASTs (especially lib.dom)
  // are unnecessary for validation. Do not use ParseNone/ParseForTypeInfo: they can
  // omit comments needed for accurate diagnostics. Compiler options/libs stay unchanged.
  host.jsDocParsingMode = typescript.JSDocParsingMode.ParseForTypeErrors;
  const originalGetSourceFile = host.getSourceFile.bind(host);
  const originalFileExists = host.fileExists.bind(host);
  const originalReadFile = host.readFile.bind(host);
  const originalDirectoryExists = host.directoryExists?.bind(host);
  const virtualDirectories = new Set<string>();
  for (const source of sources.values()) {
    for (let dir = path.dirname(source.fileName); ; dir = path.dirname(dir)) {
      virtualDirectories.add(key(dir));
      if (dir === path.dirname(dir)) break;
    }
  }
  host.getCurrentDirectory = () => cwd;
  host.fileExists = (name) => sources.has(key(name)) || originalFileExists(name);
  host.readFile = (name) => sources.get(key(name))?.text ?? originalReadFile(name);
  host.directoryExists = (name) =>
    virtualDirectories.has(key(name)) || !!originalDirectoryExists?.(name);
  host.getSourceFile = (name, languageVersion, onError, shouldCreateNewSourceFile) =>
    sources.get(key(name)) ??
    (key(name) === key(envShim.fileName) ? envShim : undefined) ??
    originalGetSourceFile(name, languageVersion, onError, shouldCreateNewSourceFile);
  host.writeFile = () => {
    throw new QairaError({
      code: 'qaira.validation.emit_forbidden',
      message: 'Validation cannot emit files.',
    });
  };
  // An alias may name a batch file or a configured project module, never a package.
  const scope: ImportScope = {
    ...(fixtures !== undefined ? { fixtures } : {}),
    helpers,
    ...(options.paths !== undefined
      ? {
          resolveAlias: (specifier: string, fromFile: string): string | undefined => {
            if (specifier.startsWith('.')) return undefined;
            const resolved = typescript.resolveModuleName(
              specifier,
              fromFile,
              options,
              host,
            ).resolvedModule;
            return resolved === undefined || resolved.isExternalLibraryImport
              ? undefined
              : key(resolved.resolvedFileName);
          },
        }
      : {}),
  };
  for (const source of sources.values()) {
    diagnostics.push(...checkGeneratedImports(typescript, source, cwd, sources, scope));
    diagnostics.push(...checkGeneratedExfiltration(typescript, source, cwd));
  }
  if (diagnostics.some((item) => item.severity === 'error')) return result();
  cancelled();
  const program = typescript.createProgram({
    rootNames: [
      ...[...sources.values()].map((source) => source.fileName),
      ...(nodeTypes ? [] : [envShim.fileName]),
    ],
    options,
    host,
  });
  const token: ts.CancellationToken = {
    isCancellationRequested: () => opts.signal?.aborted === true,
    throwIfCancellationRequested: cancelled,
  };
  const compilerDiagnostics = typescript.getPreEmitDiagnostics(program, undefined, token);
  performed = true;
  for (const diagnostic of compilerDiagnostics) {
    // Only generated code is judged: a project module it imports (the fixtures)
    // may use looser compiler settings than this strict profile.
    if (diagnostic.file !== undefined && !sources.has(key(diagnostic.file.fileName))) continue;
    const location = diagnostic.file?.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
    const finding: GeneratedTestDiagnostic = {
      code: `qaira.validation.ts${diagnostic.code}`,
      severity: diagnostic.category === typescript.DiagnosticCategory.Error ? 'error' : 'warning',
      message: typescript.flattenDiagnosticMessageText(diagnostic.messageText, '\n'),
      ...(diagnostic.file === undefined
        ? {}
        : { file: path.relative(cwd, diagnostic.file.fileName).replaceAll('\\', '/') }),
      ...(location === undefined
        ? {}
        : { line: location.line + 1, column: location.character + 1 }),
    };
    diagnostics.push(finding);
  }
  const checker = program.getTypeChecker();
  for (const file of opts.files) {
    cancelled();
    const source = sources.get(key(path.join(cwd, file.path)))!;
    diagnostics.push(
      ...checkGeneratedTestQuality(typescript, source, checker, file.kind === 'spec', cwd, scope),
    );
  }
  return result();
}

/**
 * The import aliases (`baseUrl`, `paths`) of the project's tsconfig: the one in `testDir`, else
 * the root one. The JSON (and any `extends` chain) is read, never executed; the project's
 * file list is not enumerated. A missing or unreadable tsconfig gives no aliases.
 */
function projectPathAliases(api: typeof ts, cwd: string, testDir: string): ts.CompilerOptions {
  for (const candidate of [path.join(cwd, testDir), cwd]) {
    // The compiler's config APIs expect forward slashes on every platform.
    const dir = candidate.replaceAll('\\', '/');
    const file = `${dir}/tsconfig.json`;
    if (!api.sys.fileExists(file)) continue;
    try {
      const read = api.readConfigFile(file, api.sys.readFile);
      if (read.error !== undefined) return {};
      // Only the aliases are used, so other config errors (unknown options, no inputs
      // because files are not enumerated) do not matter.
      const parsed = api.parseJsonConfigFileContent(
        read.config,
        { ...api.sys, readDirectory: () => [] },
        dir,
        undefined,
        file,
      );
      const { baseUrl, paths, pathsBasePath } = parsed.options;
      return {
        ...(baseUrl !== undefined ? { baseUrl } : {}),
        ...(paths !== undefined ? { paths } : {}),
        ...(typeof pathsBasePath === 'string' ? { pathsBasePath } : {}),
      };
    } catch {
      return {};
    }
  }
  return {};
}

/** Whether `@types/node` is installed for the project (here or in an ancestor node_modules). */
function hasNodeTypes(api: typeof ts, cwd: string): boolean {
  for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
    if (api.sys.fileExists(path.join(dir, 'node_modules', '@types', 'node', 'package.json'))) {
      return true;
    }
    if (dir === path.dirname(dir)) return false;
  }
}
