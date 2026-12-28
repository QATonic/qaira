import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));

interface PackageJsonShape {
  version?: string;
}

/** Return the CLI product version from the package that is actually running. */
export function getQairaVersion(): string {
  try {
    const packagePath = path.resolve(moduleDir, '..', 'package.json');
    const pkg = JSON.parse(readFileSync(packagePath, 'utf-8')) as PackageJsonShape;
    return pkg.version?.trim() || '0.0.0';
  } catch {
    return '0.0.0';
  }
}
