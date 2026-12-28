import { describe, expect, it } from 'vitest';
import { parsePlaywrightReport } from '../../../src/execution/playwright-report.js';

// OpenAI live run (O19): on Windows the report's file and root suite title
// are backslash paths, so stored test names read "api\users.spec.ts > …" and
// differed from the same test run on macOS/Linux.
describe('parsePlaywrightReport — Windows paths', () => {
  it('uses forward slashes in the file and the test name', () => {
    const { results } = parsePlaywrightReport({
      suites: [
        {
          title: 'api\\users.spec.ts',
          file: 'api\\users.spec.ts',
          suites: [
            {
              title: 'users',
              file: 'api\\users.spec.ts',
              specs: [
                {
                  title: 'S1: lists users',
                  file: 'api\\users.spec.ts',
                  tests: [{ results: [{ status: 'passed', duration: 5 }] }],
                },
              ],
            },
          ],
        },
      ],
    } as never);
    expect(results[0]).toMatchObject({
      file: 'api/users.spec.ts',
      name: 'api/users.spec.ts > users > S1: lists users',
    });
  });

  it('normalises a backslash title whose file already uses forward slashes', () => {
    // The shape Playwright 1.60 writes on Windows.
    const { results } = parsePlaywrightReport({
      suites: [
        {
          title: 'po\\po-login.spec.ts',
          file: 'po/po-login.spec.ts',
          specs: [
            {
              title: 'po: logs in',
              file: 'po/po-login.spec.ts',
              tests: [{ results: [{ status: 'passed', duration: 5 }] }],
            },
          ],
        },
      ],
    } as never);
    expect(results[0]!.name).toBe('po/po-login.spec.ts > po: logs in');
  });
});
