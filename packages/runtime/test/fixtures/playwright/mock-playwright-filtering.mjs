#!/usr/bin/env node
// Stand-in for `npx playwright test` that SELECTS files the way Playwright does.
//
// Unlike mock-playwright.mjs (which replays a fixed report), this script
// discovers spec files under <cwd>/<QAIRA_MOCK_TESTDIR ?? 'tests'> and applies
// positional CLI arguments with Playwright 1.56's own matching rules, copied
// from playwright/lib/util.js (parseLocationArg, forceRegExp,
// createFileMatcher): each argument is an unanchored, case-insensitive regex
// tested against the absolute file path and, on Windows, also against its
// file:// URL. No arguments means every spec runs.
//
// Each selected spec contributes one test, "<basename> > works". It fails when
// the basename is listed in QAIRA_MOCK_FAILING_FILES (comma-separated), else it
// passes; QAIRA_MOCK_FAILURE_MESSAGE sets the failure's error text. The JSON
// report goes to PLAYWRIGHT_JSON_OUTPUT_NAME. Like Playwright,
// it exits 1 with "No tests found" when filters select nothing.
//
// Must stay runnable as a bare ESM script: no @qaira/* imports.

import { readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { argv, cwd, env, exit, stderr } from 'node:process';
import { pathToFileURL } from 'node:url';

const SPEC = /\.(spec|test)\.[cm]?[jt]sx?$/;

function parseLocationArg(arg) {
  const match = /^(.*?):(\d+):?(\d+)?$/.exec(arg);
  return { file: match ? match[1] : arg };
}

function forceRegExp(pattern) {
  const match = pattern.match(/^\/(.*)\/([gi]*)$/);
  if (match) return new RegExp(match[1], match[2]);
  return new RegExp(pattern, 'gi');
}

function matches(re, filePath) {
  re.lastIndex = 0;
  if (re.test(filePath)) return true;
  if (path.sep === '\\') {
    re.lastIndex = 0;
    if (re.test(pathToFileURL(filePath).href)) return true;
  }
  return false;
}

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (SPEC.test(entry.name)) out.push(full);
  }
  return out;
}

// argv: [node, script, 'test'?, ...flags, ...positional filters]
const filters = argv
  .slice(2)
  .filter((a) => !a.startsWith('-') && a !== 'test')
  .map((a) => forceRegExp(parseLocationArg(a).file));

const testDir = path.resolve(cwd(), env.QAIRA_MOCK_TESTDIR ?? 'tests');
const all = walk(testDir).sort();
const selected =
  filters.length === 0 ? all : all.filter((f) => filters.some((re) => matches(re, f)));

if (selected.length === 0) {
  stderr.write('Error: No tests found\n');
  exit(1);
}

const failing = new Set((env.QAIRA_MOCK_FAILING_FILES ?? '').split(',').filter(Boolean));
let failed = 0;
const suites = selected.map((abs) => {
  const rel = path.relative(testDir, abs).split(path.sep).join('/');
  const base = path.basename(abs);
  const fails = failing.has(base);
  if (fails) failed++;
  return {
    title: rel,
    file: rel,
    specs: [
      {
        title: 'works',
        file: rel,
        tests: [
          {
            results: [
              {
                status: fails ? 'failed' : 'passed',
                duration: 5,
                ...(fails
                  ? {
                      error: { message: env.QAIRA_MOCK_FAILURE_MESSAGE ?? `Error: ${base} failed` },
                    }
                  : {}),
              },
            ],
          },
        ],
      },
    ],
  };
});

writeFileSync(
  env.PLAYWRIGHT_JSON_OUTPUT_NAME,
  JSON.stringify({ suites, stats: { expected: selected.length - failed, unexpected: failed } }),
);
exit(failed > 0 ? 1 : 0);
