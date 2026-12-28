/**
 * Live test H7: the step sidecar keyed tests `file::Suite › Title` (from
 * titlePath) while the report walk used `file::Title`, so any test inside
 * `test.describe` — every generated suite — lost its pass status: runs were
 * never green, `--xray-strict` and backend_divergence classification broke.
 * Both sides and the classifier lookup now use the describe path.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { xrayTestKey } from '../../../src/xray/classify-bridge.js';
import { parseStepWindowsWithSidecar } from '../../../src/xray/step-windows.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'qaira-xray-keys-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const report = {
  suites: [
    {
      title: 'auth.spec.ts',
      file: 'auth.spec.ts',
      specs: [
        { title: 'top level', file: 'auth.spec.ts', tests: [{ results: [{ status: 'passed' }] }] },
      ],
      suites: [
        {
          title: 'Login',
          file: 'auth.spec.ts',
          specs: [],
          suites: [
            {
              title: 'happy path',
              file: 'auth.spec.ts',
              specs: [
                {
                  title: 'S1: signs in',
                  file: 'auth.spec.ts',
                  tests: [{ results: [{ status: 'passed' }] }],
                },
              ],
            },
          ],
        },
      ],
    },
  ],
};

describe('xray test keys', () => {
  it('the report walk keys a described test by its describe path, like the step reporter', () => {
    const reportPath = path.join(dir, 'results.json');
    const stepsPath = path.join(dir, 'steps.ndjson');
    writeFileSync(reportPath, JSON.stringify(report));
    // What xray-step-reporter.mjs writes: titlePath().slice(3).join(' › ').
    writeFileSync(
      stepsPath,
      JSON.stringify({
        testId: 'auth.spec.ts::Login › happy path › S1: signs in',
        title: 'page.click',
        category: 'pw:api',
        startWall: 1,
        endWall: 2,
      }) + '\n',
    );
    const tests = parseStepWindowsWithSidecar(reportPath, stepsPath);
    const described = tests.find(
      (t) => t.testId === 'auth.spec.ts::Login › happy path › S1: signs in',
    );
    expect(described).toMatchObject({ passed: true });
    expect(described?.windows).toHaveLength(1);
    expect(tests.map((t) => t.testId).sort()).toEqual([
      'auth.spec.ts::Login › happy path › S1: signs in',
      'auth.spec.ts::top level',
    ]);
  });

  it('the classifier lookup turns the run row name into the same key', () => {
    expect(xrayTestKey('auth.spec.ts', 'auth.spec.ts > Login > happy path > S1: signs in')).toBe(
      'auth.spec.ts::Login › happy path › S1: signs in',
    );
    expect(xrayTestKey('tests/auth.spec.ts', 'auth.spec.ts > top level')).toBe(
      'auth.spec.ts::top level',
    );
    expect(xrayTestKey('auth.spec.ts', 'top level')).toBe('auth.spec.ts::top level');
  });
});
