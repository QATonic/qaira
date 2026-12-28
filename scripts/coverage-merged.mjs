#!/usr/bin/env node
/**
 * Cross-package merged coverage report (B6 of IMPROVEMENT_PLAN.md).
 *
 * The per-package thresholds in vitest configs measure what each
 * package's OWN tests cover — but several runtime files
 * (visual/snapshot-check.ts, healing/page-capture.ts, …) are
 * primarily exercised by the CLI's integration tests. Per-package
 * coverage shows them as low; per-published-binary coverage shows
 * them as healthy.
 *
 * This script runs `vitest --coverage` per package, then merges the
 * per-package coverage-final.json artifacts via istanbul-lib-coverage
 * (already in the tree transitively via @vitest/coverage-v8). It
 * emits a single text + html report under .coverage-merged/.
 *
 * Usage:
 *   pnpm coverage:merged
 *
 * No new top-level dependency; everything is loaded from the
 * existing pnpm store via dynamic import.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import libCoverage from 'istanbul-lib-coverage';
import libReport from 'istanbul-lib-report';
import * as reports from 'istanbul-reports';
import { pnpmInvocation } from './lib/pnpm-invocation.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const outDir = path.join(repoRoot, '.coverage-merged');

const PACKAGES = [
  { dir: 'shared', filter: '@qaira/shared' },
  { dir: 'runtime', filter: '@qaira/runtime' },
  { dir: 'skills', filter: '@qaira/skills' },
  // The published CLI intentionally uses its npm package name rather than
  // the private workspace scope used by the three internal packages.
  { dir: 'cli', filter: 'qaira' },
];

function step(s) {
  process.stdout.write(`\n→ ${s}\n`);
}

function fail(msg) {
  process.stderr.write(`✗ ${msg}\n`);
  process.exit(1);
}

step('Wipe previous merged output');
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

step(`Running coverage for ${PACKAGES.length} packages`);
for (const pkg of PACKAGES) {
  process.stdout.write(`  · ${pkg.filter}\n`);
  const pnpm = pnpmInvocation(['-F', pkg.filter, 'test', '--coverage', '--coverage.reporter=json']);
  const r = spawnSync(pnpm.command, pnpm.args, {
    cwd: repoRoot,
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  if (r.status !== 0) fail(`${pkg.filter} coverage run failed (exit=${r.status})`);
}

step('Loading per-package coverage-final.json files');
const map = libCoverage.createCoverageMap({});
for (const pkg of PACKAGES) {
  const p = path.join(repoRoot, 'packages', pkg.dir, 'coverage', 'coverage-final.json');
  if (!existsSync(p)) {
    fail(`expected coverage-final.json at ${p} — did the run actually finish?`);
  }
  const raw = JSON.parse(readFileSync(p, 'utf8'));
  map.merge(raw);
  process.stdout.write(`  · loaded ${pkg.dir} (${Object.keys(raw).length} files)\n`);
}

step('Generating merged report');
const context = libReport.createContext({
  coverageMap: map,
  dir: outDir,
  defaultSummarizer: 'pkg',
});
reports.create('text', { skipEmpty: false, skipFull: false }).execute(context);
reports.create('html', {}).execute(context);
reports.create('json-summary', {}).execute(context);

// Print a single overall total so the script's stdout is grep-friendly.
const totals = map.getCoverageSummary();
const fmt = (m) => `${m.pct.toFixed(2)}% (${m.covered}/${m.total})`;
process.stdout.write('\n━━━ Merged totals ━━━━━━━━━━━━━━━━━━━━━━\n');
process.stdout.write(`  statements: ${fmt(totals.statements)}\n`);
process.stdout.write(`  branches:   ${fmt(totals.branches)}\n`);
process.stdout.write(`  functions:  ${fmt(totals.functions)}\n`);
process.stdout.write(`  lines:      ${fmt(totals.lines)}\n`);
process.stdout.write(`\nHTML report: ${path.join(outDir, 'index.html')}\n`);
