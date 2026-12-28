import { describe, expect, it } from 'vitest';
import {
  generatedSpecFiles,
  isGeneratedTestFile,
  summarizeGeneratedRun,
} from '../../../src/generation/selection.js';

const file = (p: string): { path: string; contents: string } => ({ path: p, contents: '' });

describe('generatedSpecFiles', () => {
  it('returns null when the workflow has no writing output', () => {
    expect(generatedSpecFiles({})).toBeNull();
  });

  it('keeps only runnable spec files from write.web, in order', () => {
    const prior = {
      'write.web': {
        files: [
          file('tests/user-login/LoginPage.po.ts'),
          file('tests/user-login/user-login.spec.ts'),
          file('tests/user-login/extra.test.ts'),
        ],
      },
    };
    expect(generatedSpecFiles(prior)).toEqual([
      'tests/user-login/user-login.spec.ts',
      'tests/user-login/extra.test.ts',
    ]);
  });

  it('reads write.api output and returns [] when it has no spec files', () => {
    expect(generatedSpecFiles({ 'write.api': { files: [file('tests/api/auth.ts')] } })).toEqual([]);
  });
});

describe('isGeneratedTestFile', () => {
  const specs = ['tests/user-login/user-login.spec.ts', 'tests/x/auth.spec.ts'];

  it('matches a report path relative to the test directory or to the project', () => {
    expect(isGeneratedTestFile('user-login/user-login.spec.ts', specs, 'tests')).toBe(true);
    expect(isGeneratedTestFile('tests/user-login/user-login.spec.ts', specs, 'tests')).toBe(true);
    expect(isGeneratedTestFile('user-login\\user-login.spec.ts', specs, 'tests')).toBe(true);
  });

  it('does not match a pre-existing spec that only shares a basename or suffix', () => {
    expect(isGeneratedTestFile('auth.spec.ts', specs, 'tests')).toBe(false);
    expect(isGeneratedTestFile('old/user-login/user-login.spec.ts', specs, 'tests')).toBe(false);
  });

  // OpenAI live run (O6): `test --type api` writes under tests/api while the
  // user's Playwright testDir is tests, so results read "api/x.spec.ts".
  it('matches a path relative to a Playwright testDir above the Qaira test directory', () => {
    const api = ['tests/api/users.spec.ts'];
    expect(isGeneratedTestFile('api/users.spec.ts', api, 'tests/api')).toBe(true);
    expect(isGeneratedTestFile('users.spec.ts', api, 'tests/api')).toBe(true);
    expect(isGeneratedTestFile('other/users.spec.ts', api, 'tests/api')).toBe(false);
  });
});

describe('summarizeGeneratedRun', () => {
  const row = (testFile: string, status: string) => ({ testFile, status });

  it('counts results per generated file and reports results from other files separately', () => {
    const summary = summarizeGeneratedRun(
      ['tests/a.spec.ts', 'tests/b.spec.ts'],
      [
        row('a.spec.ts', 'passed'),
        row('a.spec.ts', 'failed'),
        row('a.spec.ts', 'skipped'),
        row('a.spec.ts', 'flaky'),
        row('auth.spec.ts', 'failed'),
      ],
      'tests',
    );
    expect(summary.files).toEqual([
      { file: 'tests/a.spec.ts', passed: 1, failed: 1, flaky: 1, skipped: 1, total: 4 },
      { file: 'tests/b.spec.ts', passed: 0, failed: 0, flaky: 0, skipped: 0, total: 0 },
    ]);
    expect(summary.otherResults).toBe(1);
  });
});
