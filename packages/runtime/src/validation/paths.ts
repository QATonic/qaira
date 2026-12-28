import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { isPortableRelativePath } from '@qaira/shared';
import type { GeneratedTestDiagnostic, ValidateGeneratedTestsOptions } from './types.js';

/** Portable generated paths exclude drive letters, traversal and Windows device names. */
export function portableRelativePath(value: string): boolean {
  // One definition, shared with the GeneratedFile schema (defect 3).
  return isPortableRelativePath(value);
}

/** Reject symlinks, including dangling ones, and non-directory ancestors. */
export function safeDestination(cwd: string, relative: string): boolean {
  const parts = relative.split('/');
  let current = cwd;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) return false;
      if (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile()) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false;
    }
  }
  return true;
}

/** Check the complete batch before reading its imports or constructing a compiler program. */
export function validateGeneratedPaths(opts: ValidateGeneratedTestsOptions): {
  cwd: string;
  diagnostics: GeneratedTestDiagnostic[];
  /** Absolute, forward-slash path of a valid fixtures module. */
  fixtures?: string;
  /** Absolute, forward-slash paths of the valid helper modules. */
  helpers: string[];
} {
  const diagnostics: GeneratedTestDiagnostic[] = [];
  const fail = (message: string, file?: string): void => {
    diagnostics.push({
      code: 'qaira.validation.input_invalid',
      severity: 'error',
      message,
      ...(file === undefined ? {} : { file }),
    });
  };
  let cwd = path.resolve(opts.cwd);
  try {
    cwd = realpathSync(cwd);
    if (!lstatSync(cwd).isDirectory()) fail('Project root must be an existing directory.');
  } catch {
    fail('Project root must be an existing directory.');
  }
  if (!portableRelativePath(opts.testDir))
    fail('testDir must be a portable project-relative path.');
  if (opts.files.length === 0 || opts.files.length > 100) fail('Provide between 1 and 100 files.');
  if (!opts.files.some((file) => file.kind === 'spec')) fail('At least one spec file is required.');
  const names = new Set<string>();
  let bytes = 0;
  for (const file of opts.files) {
    bytes += Buffer.byteLength(file.contents, 'utf8');
    const key = file.path.toLowerCase();
    if (names.has(key)) fail('Generated paths must be unique, including case.', file.path);
    names.add(key);
    if (
      !portableRelativePath(file.path) ||
      !file.path.startsWith(`${opts.testDir}/`) ||
      !file.path.endsWith('.ts') ||
      file.path.endsWith('.d.ts')
    ) {
      fail(
        'Generate .ts source files strictly beneath testDir; declarations are not supported.',
        file.path,
      );
    } else if (!safeDestination(cwd, file.path)) {
      fail(
        'Generated paths cannot traverse symlinks or incompatible existing file types.',
        file.path,
      );
    }
  }
  if (bytes > 2 * 1024 * 1024) fail('Generated source exceeds the 2 MiB batch limit.');
  let fixtures: string | undefined;
  if (opts.fixtures !== undefined) {
    fixtures = projectModule(cwd, opts.fixtures);
    if (fixtures === undefined) {
      fail(
        'testing.fixtures must name an existing .ts module inside the project (no symlinks).',
        opts.fixtures,
      );
    }
  }
  const helpers: string[] = [];
  for (const helper of opts.helpers ?? []) {
    const resolved = projectModule(cwd, helper);
    if (resolved !== undefined) helpers.push(resolved);
    else {
      fail(
        'testing.helpers entries must name existing .ts modules inside the project (no symlinks).',
        helper,
      );
    }
  }
  return { cwd, diagnostics, helpers, ...(fixtures !== undefined ? { fixtures } : {}) };
}

/**
 * The absolute, forward-slash path of an existing project `.ts` module, or undefined when
 * `relative` is not portable, is a declaration file, or reaches through a symlink.
 */
export function projectModule(cwd: string, relative: string): string | undefined {
  const valid =
    portableRelativePath(relative) &&
    relative.endsWith('.ts') &&
    !relative.endsWith('.d.ts') &&
    safeDestination(cwd, relative) &&
    (() => {
      try {
        return lstatSync(path.join(cwd, relative)).isFile();
      } catch {
        return false;
      }
    })();
  return valid ? path.resolve(cwd, relative).replaceAll('\\', '/') : undefined;
}

/**
 * The project modules generated tests may import, from workflow args: the fixtures module
 * (`testing.fixtures`) and helper modules (`testing.helpers`).
 */
export function projectModuleArgs(args: Record<string, unknown>): {
  fixtures?: string;
  helpers?: string[];
} {
  const helpers = Array.isArray(args['helpers'])
    ? args['helpers'].filter((h): h is string => typeof h === 'string')
    : [];
  return {
    ...(typeof args['fixtures'] === 'string' ? { fixtures: args['fixtures'] } : {}),
    ...(helpers.length > 0 ? { helpers } : {}),
  };
}
