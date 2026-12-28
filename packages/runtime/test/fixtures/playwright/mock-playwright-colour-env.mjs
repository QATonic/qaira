#!/usr/bin/env node
// Stand-in for `npx playwright test` (defect 6): writes a report with one
// failed test whose error is coloured the way Playwright's JSON reporter
// colours it, and whose text records the FORCE_COLOR / NO_COLOR values this
// child was started with. Must stay a bare ESM script: no @qaira/* imports.
import { writeFileSync } from 'node:fs';
import { env, exit } from 'node:process';

const ESC = '\u001b';
const seen = `FORCE_COLOR=${env.FORCE_COLOR ?? 'unset'} NO_COLOR=${env.NO_COLOR ?? 'unset'}`;
const message = `Error: ${ESC}[2mexpect(${ESC}[22m${ESC}[31mlocator${ESC}[39m${ESC}[2m)${ESC}[22m failed ${ESC}[31m${seen}${ESC}[39m`;
writeFileSync(
  env.PLAYWRIGHT_JSON_OUTPUT_NAME,
  JSON.stringify({
    stats: { expected: 0, unexpected: 1 },
    suites: [
      {
        title: 'colour.spec.ts',
        file: 'colour.spec.ts',
        specs: [
          {
            title: 'coloured failure',
            file: 'colour.spec.ts',
            tests: [
              {
                results: [
                  {
                    status: 'failed',
                    duration: 5,
                    error: {
                      message,
                      stack: `${message}\n    at ${ESC}[2m/project/colour.spec.ts:3:7${ESC}[22m`,
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  }),
);
exit(1);
