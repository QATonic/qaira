/** A proposed file, not a path to code that should be loaded or executed. */
export type GeneratedTestFile = {
  path: string;
  contents: string;
  kind: 'spec' | 'page_object' | 'fixture' | 'helper';
};

/** Source locations are one-based and relative to the consumer project. */
export type GeneratedTestDiagnostic = {
  code: string;
  severity: 'error' | 'warning';
  message: string;
  file?: string;
  line?: number;
  column?: number;
};

/** Versioned result of the strict, non-executing TypeScript validation profile. */
export type GeneratedTestValidation = {
  profile: 'playwright-strict-v1';
  status: 'passed' | 'failed';
  compiler: { performed: boolean; version: string };
  diagnostics: GeneratedTestDiagnostic[];
};

/** Validation uses installed dependency declarations, never project configuration code. */
export type ValidateGeneratedTestsOptions = {
  cwd: string;
  testDir: string;
  files: readonly GeneratedTestFile[];
  /**
   * The project's fixtures module (`testing.fixtures`), project-relative. Generated files may
   * import it, and its `test`/`expect` count as Playwright's. It is type-checked, never run.
   */
  fixtures?: string;
  /**
   * Existing project modules (`testing.helpers`), project-relative, that generated files may
   * import: page objects, data builders, API clients. Type-checked with the batch, never run;
   * only findings in generated files are reported.
   */
  helpers?: readonly string[];
  signal?: AbortSignal;
  /**
   * Limits for the child process the compiler runs in (defaults: `VALIDATION_LIMITS`). Running
   * from source, with no built worker, validation runs in-process without them.
   */
  limits?: { heapMb?: number; timeoutMs?: number };
  /** The worker entry to run; tests substitute a stub. Defaults to the built worker. */
  workerScript?: string;
};
