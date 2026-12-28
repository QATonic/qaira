#!/usr/bin/env node
// Tiny stand-in for `npx playwright test` used by W4-T1 unit tests.
//
// Reads a fixture JSON via the QAIRA_MOCK_PLAYWRIGHT_REPORT env var (or
// the first positional arg starting with --report=), copies it to the
// path Playwright would use (PLAYWRIGHT_JSON_OUTPUT_NAME), and exits
// with a code controlled by QAIRA_MOCK_PLAYWRIGHT_EXIT (default 0).
//
// This intentionally does NOT depend on @qaira/* — it must be runnable
// as a bare ESM script under `node`, which is what the adapter spawns
// in test mode.

import { copyFileSync, existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { argv, env, exit, stderr } from 'node:process';

const reportFixture =
  env.QAIRA_MOCK_PLAYWRIGHT_REPORT ??
  (() => {
    const flag = argv.find((a) => a.startsWith('--report='));
    return flag ? flag.slice('--report='.length) : null;
  })();

const exitCodeRaw = env.QAIRA_MOCK_PLAYWRIGHT_EXIT;
const exitCode = exitCodeRaw === undefined ? 0 : Number.parseInt(exitCodeRaw, 10);

const writeMode = env.QAIRA_MOCK_PLAYWRIGHT_OUTPUT_MODE ?? 'file';
//  - "file":  copy the fixture to PLAYWRIGHT_JSON_OUTPUT_NAME (matches
//             real Playwright behaviour with the env var set).
//  - "stdout": print the fixture to stdout (covers the fallback parse
//             path in the adapter).
//  - "none":  write nothing (covers errored / parse-failed path).

if (reportFixture === null && writeMode !== 'none') {
  stderr.write('mock-playwright: no QAIRA_MOCK_PLAYWRIGHT_REPORT or --report= path supplied\n');
  exit(2);
}

if (writeMode === 'file') {
  const out = env.PLAYWRIGHT_JSON_OUTPUT_NAME;
  if (!out) {
    stderr.write('mock-playwright: PLAYWRIGHT_JSON_OUTPUT_NAME not set\n');
    exit(3);
  }
  if (!existsSync(reportFixture)) {
    stderr.write(`mock-playwright: fixture missing at ${reportFixture}\n`);
    exit(4);
  }
  copyFileSync(path.resolve(reportFixture), out);
} else if (writeMode === 'stdout') {
  if (!existsSync(reportFixture)) {
    stderr.write(`mock-playwright: fixture missing at ${reportFixture}\n`);
    exit(4);
  }
  // Defer the import to avoid the small startup cost when not used.
  const { readFileSync } = await import('node:fs');
  process.stdout.write(readFileSync(path.resolve(reportFixture), 'utf-8'));
} else if (writeMode === 'none') {
  // Intentionally write nothing. Lets us exercise the parse-failed path.
  void writeFileSync;
}

exit(Number.isFinite(exitCode) ? exitCode : 0);
