import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { detectProject } from '../../../src/utils/detect.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-detect-'));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

function writePackageJson(content: object): void {
  writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify(content, null, 2), 'utf-8');
}

describe('detectProject', () => {
  it('reports an empty directory as empty + not-a-project', () => {
    const d = detectProject(tmpDir);
    expect(d.isEmpty).toBe(true);
    expect(d.looksLikeProject).toBe(false);
    expect(d.packageJson).toBeNull();
    expect(d.hasPlaywright).toBe(false);
    expect(d.testDir).toBeNull();
    expect(d.packageManager).toBe('unknown');
  });

  it('reads package.json name', () => {
    writePackageJson({ name: 'sample-app' });
    const d = detectProject(tmpDir);
    expect(d.looksLikeProject).toBe(true);
    expect(d.projectName).toBe('sample-app');
  });

  it('detects Playwright in dependencies', () => {
    writePackageJson({
      name: 'p',
      dependencies: { '@playwright/test': '^1.42.0' },
    });
    const d = detectProject(tmpDir);
    expect(d.hasPlaywright).toBe(true);
    expect(d.playwrightVersion).toBe('^1.42.0');
  });

  it('detects Playwright in devDependencies', () => {
    writePackageJson({
      name: 'p',
      devDependencies: { '@playwright/test': '1.45.0' },
    });
    const d = detectProject(tmpDir);
    expect(d.hasPlaywright).toBe(true);
    expect(d.playwrightVersion).toBe('1.45.0');
  });

  it.each([
    ['pnpm-lock.yaml', 'pnpm'],
    ['bun.lockb', 'bun'],
    ['yarn.lock', 'yarn'],
    ['package-lock.json', 'npm'],
  ] as const)('detects %s lockfile as %s', (lockfile, expected) => {
    writePackageJson({ name: 'p' });
    writeFileSync(path.join(tmpDir, lockfile), '');
    expect(detectProject(tmpDir).packageManager).toBe(expected);
  });

  it('prefers pnpm over npm when both lockfiles exist', () => {
    writePackageJson({ name: 'p' });
    writeFileSync(path.join(tmpDir, 'pnpm-lock.yaml'), '');
    writeFileSync(path.join(tmpDir, 'package-lock.json'), '');
    expect(detectProject(tmpDir).packageManager).toBe('pnpm');
  });

  it.each(['tests', 'e2e', 'playwright'])('detects %s/ as the test directory', (dirname) => {
    writePackageJson({ name: 'p' });
    mkdirSync(path.join(tmpDir, dirname));
    expect(detectProject(tmpDir).testDir).toBe(dirname);
  });

  it('falls back to directory basename when package.json has no name', () => {
    writePackageJson({});
    expect(detectProject(tmpDir).projectName).toBe(path.basename(tmpDir));
  });

  it('handles malformed package.json gracefully', () => {
    writeFileSync(path.join(tmpDir, 'package.json'), '{ not valid json', 'utf-8');
    const d = detectProject(tmpDir);
    expect(d.packageJson).toBeNull();
    expect(d.looksLikeProject).toBe(false);
  });
});
