import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

export type PackageManager = 'pnpm' | 'bun' | 'yarn' | 'npm' | 'unknown';

export interface ProjectDetection {
  /** Project's package.json content, or null if missing. */
  packageJson: PackageJsonShape | null;
  /** Package manager inferred from lockfile. */
  packageManager: PackageManager;
  /** Whether @playwright/test is in the project's dependencies. */
  hasPlaywright: boolean;
  /** Detected Playwright version (from package.json). */
  playwrightVersion: string | null;
  /** Existing test directory (`tests/`, `e2e/`, `playwright/`) or null. */
  testDir: string | null;
  /** Best-guess project name from package.json or the directory basename. */
  projectName: string;
  /** True iff the cwd has a package.json AND is writable. */
  looksLikeProject: boolean;
  /** True if the directory has no entries at all. */
  isEmpty: boolean;
}

interface PackageJsonShape {
  name?: string;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

/**
 * Inspect a project root and report what Qaira can infer about it. Pure (no
 * writes); used by `qaira init` to populate prompts and config defaults.
 */
export function detectProject(projectRoot: string): ProjectDetection {
  const packageJson = readPackageJson(projectRoot);
  const packageManager = detectPackageManager(projectRoot);
  const playwrightVersion = readPlaywrightVersion(packageJson);
  const hasPlaywright = playwrightVersion !== null;
  const testDir = detectTestDir(projectRoot);
  const projectName = packageJson?.name ?? path.basename(path.resolve(projectRoot));
  const isEmpty = directoryIsEmpty(projectRoot);
  const looksLikeProject = packageJson !== null;

  return {
    packageJson,
    packageManager,
    hasPlaywright,
    playwrightVersion,
    testDir,
    projectName,
    looksLikeProject,
    isEmpty,
  };
}

function readPackageJson(projectRoot: string): PackageJsonShape | null {
  const p = path.join(projectRoot, 'package.json');
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf-8')) as PackageJsonShape;
  } catch {
    return null;
  }
}

function detectPackageManager(projectRoot: string): PackageManager {
  // Order matches QAIRA_CLICommands.md §1: pnpm > bun > yarn > npm.
  if (existsSync(path.join(projectRoot, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(path.join(projectRoot, 'bun.lockb'))) return 'bun';
  if (existsSync(path.join(projectRoot, 'yarn.lock'))) return 'yarn';
  if (existsSync(path.join(projectRoot, 'package-lock.json'))) return 'npm';
  return 'unknown';
}

function readPlaywrightVersion(pkg: PackageJsonShape | null): string | null {
  if (!pkg) return null;
  return (
    pkg.dependencies?.['@playwright/test'] ?? pkg.devDependencies?.['@playwright/test'] ?? null
  );
}

function detectTestDir(projectRoot: string): string | null {
  for (const candidate of ['tests', 'e2e', 'playwright']) {
    const full = path.join(projectRoot, candidate);
    if (existsSync(full)) {
      try {
        if (statSync(full).isDirectory()) return candidate;
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

function directoryIsEmpty(projectRoot: string): boolean {
  try {
    const stats = statSync(projectRoot);
    if (!stats.isDirectory()) return false;
    return readdirSync(projectRoot).length === 0;
  } catch {
    return false;
  }
}
