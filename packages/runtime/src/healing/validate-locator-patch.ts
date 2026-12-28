import path from 'node:path';
import type { GeneratedTestDiagnostic, GeneratedTestValidation } from '../validation/types.js';
import { validateGeneratedTests } from '../validation/validate-generated-tests.js';

export type LocatorPatchValidation = {
  profile: 'playwright-strict-v1-differential-healing';
  status: 'passed' | 'failed';
  compiler: GeneratedTestValidation['compiler'];
  diagnostics: GeneratedTestDiagnostic[];
  beforeDiagnosticCount: number;
  afterDiagnosticCount: number;
};

export type ValidateLocatorPatchOptions = {
  cwd: string;
  testDir: string;
  testFile: string;
  beforeContents: string;
  afterContents: string;
  /** Project modules the test may import (`testing.fixtures`, `testing.helpers`). */
  fixtures?: string;
  helpers?: readonly string[];
  signal?: AbortSignal;
};

function diagnosticKey(diagnostic: GeneratedTestDiagnostic): string {
  return `${diagnostic.code}\u0000${diagnostic.severity}\u0000${diagnostic.message}`;
}

function addedDiagnostics(
  before: readonly GeneratedTestDiagnostic[],
  after: readonly GeneratedTestDiagnostic[],
): GeneratedTestDiagnostic[] {
  const remaining = new Map<string, number>();
  for (const diagnostic of before) {
    const key = diagnosticKey(diagnostic);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  return after.filter((diagnostic) => {
    const key = diagnosticKey(diagnostic);
    const count = remaining.get(key) ?? 0;
    if (count === 0) return true;
    remaining.set(key, count - 1);
    return false;
  });
}

/**
 * Reject new compiler/static-policy findings while tolerating identical pre-existing findings.
 * Both versions are virtual inputs: validation never loads project configuration or emits code.
 */
export async function validateLocatorPatch(
  opts: ValidateLocatorPatchOptions,
): Promise<LocatorPatchValidation> {
  const absolute = path.isAbsolute(opts.testFile)
    ? path.resolve(opts.testFile)
    : path.resolve(opts.cwd, opts.testFile);
  const relative = path.relative(path.resolve(opts.cwd), absolute).replaceAll('\\', '/');
  const validate = (contents: string) =>
    validateGeneratedTests({
      cwd: opts.cwd,
      testDir: opts.testDir,
      files: [{ path: relative, contents, kind: 'spec' }],
      ...(opts.fixtures !== undefined ? { fixtures: opts.fixtures } : {}),
      ...(opts.helpers !== undefined ? { helpers: opts.helpers } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  const before = await validate(opts.beforeContents);
  const after = await validate(opts.afterContents);
  let diagnostics = addedDiagnostics(before.diagnostics, after.diagnostics);
  // A comparison is not meaningful when validation could not reach the compiler, or when the
  // Playwright declaration dependency is unresolved: in either case locator types are unknown.
  if (!before.compiler.performed || !after.compiler.performed) {
    diagnostics = [...after.diagnostics];
  } else {
    for (const diagnostic of after.diagnostics.filter(
      (item) => item.code === 'qaira.validation.ts2307',
    )) {
      if (!diagnostics.includes(diagnostic)) diagnostics.push(diagnostic);
    }
  }
  return {
    profile: 'playwright-strict-v1-differential-healing',
    status: diagnostics.some((diagnostic) => diagnostic.severity === 'error') ? 'failed' : 'passed',
    compiler: after.compiler,
    diagnostics,
    beforeDiagnosticCount: before.diagnostics.length,
    afterDiagnosticCount: after.diagnostics.length,
  };
}
