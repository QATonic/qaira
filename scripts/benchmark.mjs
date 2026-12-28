#!/usr/bin/env node
/**
 * Qaira benchmark runner (v0.6 exit gate).
 *
 *   pnpm bench                          # replay: recorded model answers, no key, no cost
 *   pnpm bench -- --live                # live: the configured provider answers (Anthropic)
 *   pnpm bench -- --live --provider=openai
 *
 * Runs the seeded-app scenarios (packages/cli/test/benchmark, against
 * examples/benchmark/acme-shop), prints a scoreboard, and exits 1 when a gated
 * metric misses its target. In replay every gated metric must pass; in live,
 * metrics that measure the model (classification, healing, generation) are
 * reported but only the machinery gates (secret leaks, evidence, assertion
 * safety, xray, a11y, visual) fail the run.
 *
 * Requires @playwright/test and @axe-core/playwright resolvable from
 * examples/benchmark/acme-shop (run `npm install` there, then
 * `npx playwright install chromium`), and a built workspace (`pnpm build`).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const live = argv.includes('--live');
const provider = argv.find((a) => a.startsWith('--provider='))?.split('=')[1] ?? 'anthropic';
const mode = live ? 'live' : 'replay';
// Live results are per provider, so the two providers can run side by side.
const resultsFile = path.join(
  repoRoot,
  'benchmark-results',
  live ? `live-${provider}.json` : `${mode}.json`,
);

if (live) {
  const keyEnv = provider === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY';
  if (!process.env[keyEnv]) {
    process.stderr.write(`✗ --live needs ${keyEnv} in the environment.\n`);
    process.exit(1);
  }
}

// Each benchmark file appends its metrics: start from an empty results file.
rmSync(resultsFile, { force: true });
process.stdout.write(`Qaira benchmark — ${mode}${live ? ` (${provider})` : ''}\n\n`);
const vitest = spawnSync(
  process.platform === 'win32' ? 'npx.cmd' : 'npx',
  ['vitest', 'run', '-c', 'vitest.benchmark.config.ts'],
  {
    cwd: path.join(repoRoot, 'packages', 'cli'),
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env: {
      ...process.env,
      QAIRA_BENCH_MODE: mode,
      QAIRA_BENCH_PROVIDER: provider,
      QAIRA_BENCH_RESULTS: resultsFile,
    },
  },
);

if (!existsSync(resultsFile)) {
  process.stderr.write(
    `✗ no results were written (${resultsFile}); vitest exit ${vitest.status}\n`,
  );
  process.exit(1);
}
const results = JSON.parse(readFileSync(resultsFile, 'utf-8'));

const meets = (value, target) =>
  target === undefined ||
  (target.op === '=='
    ? value === target.value
    : target.op === '>='
      ? value >= target.value
      : value <= target.value);
const gated = (m) => m.gate === 'always' || (m.gate === 'replay' && mode === 'replay');

const rows = results.metrics.map((m) => {
  const ok = meets(m.value, m.target);
  const status = m.target === undefined ? '·' : ok ? '✓' : gated(m) ? '✗' : '⚠';
  const target = m.target ? `${m.target.op} ${m.target.value}` : '';
  return { m, ok, status, target };
});

process.stdout.write('\nSuite           Metric                          Value       Target   \n');
for (const { m, status, target } of rows) {
  const value = Number.isInteger(m.value) ? String(m.value) : m.value.toFixed(3);
  process.stdout.write(
    `${status} ${m.suite.padEnd(14)} ${m.metric.padEnd(31)} ${value.padEnd(11)} ${target.padEnd(8)} ${m.detail ?? ''}\n`,
  );
}
const failed = rows.filter((r) => !r.ok && gated(r.m));
process.stdout.write(
  `\n${failed.length === 0 ? '✓' : '✗'} ${rows.length} metrics, ${failed.length} gated metric(s) missed their target.` +
    ` Results: ${path.relative(repoRoot, resultsFile)}\n`,
);
process.exit(failed.length === 0 && vitest.status === 0 ? 0 : 1);
