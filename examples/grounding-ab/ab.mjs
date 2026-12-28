#!/usr/bin/env node
// grounding-ab — controlled A/B for v0.5 DOM grounding.
//
// Generates the SAME feature twice against the SAME no-test-id site, once
// BLIND (`qaira test --no-ground`, pre-0.5) and once GROUNDED (the default),
// runs both suites, and prints the pass-rate delta + the locator warnings
// grounding surfaced. Same model, same site, same feature — grounding is the
// only variable.
//
// Usage:
//   export ANTHROPIC_API_KEY=sk-ant-...        # fresh key; never commit it
//   node ab.mjs "<feature description>" [--base-url https://...] [--keep]
//
// No key is read from or written to any file — it must be in the environment.

import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  existsSync,
  symlinkSync,
  readdirSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
// The built CLI binary in this monorepo. (Run `pnpm build` first.)
const Qaira = path.resolve(HERE, '../../packages/cli/dist/index.js');

// ── args ──────────────────────────────────────────────────────────────
const argv = process.argv.slice(2);
const feature = argv.find((a) => !a.startsWith('--'));
const baseUrl =
  argFlag('--base-url') ??
  // A real, stable, public site with NO data-testid attributes — grounding's
  // home turf. Override with --base-url to target your own app.
  'https://www.iana.org/help/example-domains';
const keep = argv.includes('--keep');

if (!feature) {
  console.error('usage: node ab.mjs "<feature description>" [--base-url <url>] [--keep]');
  process.exit(2);
}
if (!process.env.ANTHROPIC_API_KEY && !process.env.OPENAI_API_KEY) {
  console.error('error: set ANTHROPIC_API_KEY (or OPENAI_API_KEY) in your environment first.');
  console.error('       Never paste a key into a file in this repo.');
  process.exit(2);
}

function argFlag(name) {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : undefined;
}

// ── one arm of the A/B ──────────────────────────────────────────────────
function runArm(label, { ground }) {
  const dir = mkdtempSync(path.join(tmpdir(), `qaira-ab-${label}-`));
  mkdirSync(path.join(dir, '.qaira'), { recursive: true });
  writeFileSync(
    path.join(dir, '.qaira', 'config.yaml'),
    [
      'version: 1',
      // TRUST comes from the command line: project config cannot turn it on.
      'mode: LITE',
      'app:',
      `  baseUrl: ${baseUrl}`,
      'testing:',
      '  framework: playwright',
      '  testDir: tests',
      `  groundLocators: ${ground ? 'true' : 'false'}`,
      'llm:',
      '  maxLlmCallsPerWorkflow: 25',
      '',
    ].join('\n'),
  );
  // Minimal Playwright config so `qaira run` can execute the generated specs.
  writeFileSync(
    path.join(dir, 'playwright.config.ts'),
    [
      "import { defineConfig } from '@playwright/test';",
      `export default defineConfig({ testDir: 'tests', use: { baseURL: '${baseUrl}' }, reporter: 'json' });`,
      '',
    ].join('\n'),
  );
  // Reuse this example's installed Playwright so we don't reinstall per arm.
  symlinkNodeModules(dir);

  console.error(
    `\n──── ${label.toUpperCase()} (${ground ? 'grounded' : 'blind --no-ground'}) ────`,
  );
  const testArgs = ['test', feature, '--yes', '--mode', 'TRUST'];
  if (!ground) testArgs.push('--no-ground');
  const gen = qaira(dir, testArgs);
  const warnings = countLocatorWarnings(gen.stdout + gen.stderr);

  // A full generate (intake+risk+design+write) legitimately takes minutes; if
  // the gen process was killed by the timeout it leaves no specs. Count the
  // generated spec files so we can distinguish "generation failed" (→ no fair
  // comparison) from "tests ran and failed".
  const specCount = countSpecFiles(path.join(dir, 'tests'));
  if (gen.killed || specCount === 0) {
    if (!keep) rmSync(dir, { recursive: true, force: true });
    return { generationFailed: true, killed: gen.killed, warnings, genExit: gen.status, dir };
  }

  const run = qaira(dir, ['run', '--mode', 'TRUST']);
  const counts = parseRunCounts(run.stdout + run.stderr);

  if (!keep) rmSync(dir, { recursive: true, force: true });
  return { ...counts, warnings, genExit: gen.status, runExit: run.status, dir };
}

function countSpecFiles(testsDir) {
  if (!existsSync(testsDir)) return 0;
  let n = 0;
  for (const entry of readdirSync(testsDir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && entry.name.endsWith('.spec.ts')) n += 1;
  }
  return n;
}

function qaira(cwd, args) {
  const r = spawnSync(process.execPath, [Qaira, ...args], {
    cwd,
    encoding: 'utf8',
    env: process.env,
    // A full `qaira test` (4 LLM skills, design+write can each take 1-3 min)
    // can run 6-8 min. Give it headroom so the blind arm isn't killed mid-write.
    timeout: 10 * 60 * 1000,
  });
  process.stderr.write(r.stdout ?? '');
  process.stderr.write(r.stderr ?? '');
  return r;
}

function symlinkNodeModules(dir) {
  const src = path.join(HERE, 'node_modules');
  const dst = path.join(dir, 'node_modules');
  if (existsSync(src) && !existsSync(dst)) {
    try {
      // junction works on Windows without admin; falls back to copy-less skip.
      symlinkSync(src, dst, 'junction');
    } catch {
      /* if symlink fails, the user can `npm i` inside --keep dirs */
    }
  }
}

// `N passed, M failed, F flaky, S skipped` from the run summary line.
function parseRunCounts(out) {
  const m = out.match(/(\d+)\s+passed,\s+(\d+)\s+failed,\s+(\d+)\s+flaky,\s+(\d+)\s+skipped/);
  if (!m) return { passed: null, failed: null, total: null };
  const passed = +m[1];
  const failed = +m[2];
  const flaky = +m[3];
  const skipped = +m[4];
  return { passed, failed, flaky, skipped, total: passed + failed + flaky + skipped };
}

// The writing-phase warning header we emit when grounded locators don't match.
function countLocatorWarnings(out) {
  const m = out.match(/(\d+)\s+generated locator\(s\) don't cleanly match/);
  return m ? +m[1] : 0;
}

// ── run both arms + report ──────────────────────────────────────────────
console.error(`feature : ${feature}`);
console.error(`baseUrl : ${baseUrl}`);

const blind = runArm('blind', { ground: false });
const grounded = runArm('grounded', { ground: true });

const rate = (c) =>
  c.generationFailed
    ? `gen-failed${c.killed ? ' (timeout)' : ''}`
    : c.total
      ? `${c.passed}/${c.total}`
      : 'n/a';
const pct = (c) => (!c.generationFailed && c.total ? (c.passed / c.total) * 100 : null);
const delta =
  pct(blind) !== null && pct(grounded) !== null ? (pct(grounded) - pct(blind)).toFixed(0) : '?';

console.error('\n══════════════════════ RESULT ══════════════════════');
console.error(`                     BLIND        GROUNDED`);
console.error(`  passed / total     ${rate(blind).padEnd(12)} ${rate(grounded)}`);
console.error(`  locator warnings   ${'—'.padEnd(12)} ${grounded.warnings} flagged pre-run`);
console.error(
  `  Δ pass-rate                     ${delta === '?' ? '?' : (delta >= 0 ? '+' : '') + delta + ' pts'}`,
);
console.error('═════════════════════════════════════════════════════');
if (keep)
  console.error(
    `\n(--keep) temp projects left at:\n  blind:    ${blind.dir}\n  grounded: ${grounded.dir}`,
  );
