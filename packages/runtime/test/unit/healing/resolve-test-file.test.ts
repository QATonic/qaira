import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveTestFile } from '../../../src/healing/resolve-test-file.js';

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'qaira-resolve-'));
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function write(rel: string): void {
  const abs = path.join(cwd, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  writeFileSync(abs, '// stub\n', 'utf-8');
}

describe('resolveTestFile', () => {
  it('prefixes a report-relative path with the default testDir (tests/)', () => {
    // Playwright reports "login.spec.ts"; the file is at tests/login.spec.ts.
    write('tests/login.spec.ts');
    expect(resolveTestFile('login.spec.ts', cwd)).toBe(path.join('tests', 'login.spec.ts'));
  });

  it('honours a configured testDir', () => {
    write('e2e/checkout.spec.ts');
    expect(resolveTestFile('checkout.spec.ts', cwd, 'e2e')).toBe(
      path.join('e2e', 'checkout.spec.ts'),
    );
  });

  it('resolves an already-prefixed path that exists (normalised to OS sep)', () => {
    write('tests/auth/login.spec.ts');
    // The '' candidate matches first; path.join normalises separators.
    expect(resolveTestFile('tests/auth/login.spec.ts', cwd)).toBe(
      path.join('tests', 'auth', 'login.spec.ts'),
    );
  });

  it('passes absolute paths through unchanged', () => {
    const abs = path.join(cwd, 'tests', 'x.spec.ts');
    write('tests/x.spec.ts');
    expect(resolveTestFile(abs, cwd)).toBe(abs);
  });

  it('falls back to the input unchanged when nothing matches', () => {
    expect(resolveTestFile('nope.spec.ts', cwd)).toBe('nope.spec.ts');
  });
});
