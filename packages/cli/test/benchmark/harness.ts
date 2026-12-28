/**
 * Benchmark harness helpers (v0.6 exit gate; run with `pnpm bench`).
 *
 * Each scenario runs real Qaira commands in-process against the seeded
 * `examples/benchmark/acme-shop` app with a planted problem switched on, and
 * records metrics against that app's ground truth. Two modes:
 *
 *   replay (default, CI on every push): model responses are recorded answers
 *     (the correct ones), so the run measures Qaira's own machinery — test
 *     execution, rules, heal application and verification, xray, a11y,
 *     visual diffing, redaction, evidence — deterministically and for free.
 *   live (nightly / manual): the configured provider answers, so the run
 *     also measures model quality (classification, healing, generation).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MockLlmClient } from '@qaira/runtime/test-helpers';
import { runConfig } from '../../src/commands/config.js';
import { runInit } from '../../src/commands/init.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const repoRoot = path.resolve(here, '../../../..');
export const appDir = path.join(repoRoot, 'examples', 'benchmark', 'acme-shop');

export type BenchMode = 'replay' | 'live';
export const MODE: BenchMode = process.env['QAIRA_BENCH_MODE'] === 'live' ? 'live' : 'replay';
const PROVIDER = process.env['QAIRA_BENCH_PROVIDER'] === 'openai' ? 'openai' : 'anthropic';

export type GroundTruth = {
  credentials: { email: string; password: string };
  secrets: string[];
  scenarios: Record<string, Record<string, unknown>>;
};
export const truth = JSON.parse(
  readFileSync(path.join(appDir, 'ground-truth.json'), 'utf-8'),
) as GroundTruth;

/**
 * One measured value. `gate` says when it must meet `target` for the run to
 * pass: always (both modes), only in replay (recorded answers make it
 * deterministic), or never (reported only, e.g. live model quality).
 */
export type Metric = {
  suite: string;
  metric: string;
  value: number;
  target?: { op: '>=' | '<=' | '=='; value: number };
  gate: 'always' | 'replay' | 'none';
  detail?: string;
};

const metrics: Metric[] = [];

export function record(m: Metric): void {
  metrics.push(m);
}

/**
 * Write every recorded metric to the results file the runner reads. Each
 * benchmark file runs in its own worker: under the runner (which clears the
 * file first) they append to one file; run directly, each file overwrites it.
 */
export function writeResults(): string {
  const viaRunner = process.env['QAIRA_BENCH_RESULTS'] !== undefined;
  const file =
    process.env['QAIRA_BENCH_RESULTS'] ?? path.join(repoRoot, 'benchmark-results', `${MODE}.json`);
  mkdirSync(path.dirname(file), { recursive: true });
  const earlier =
    viaRunner && existsSync(file)
      ? ((JSON.parse(readFileSync(file, 'utf-8')) as { metrics?: Metric[] }).metrics ?? [])
      : [];
  metrics.unshift(...earlier);
  writeFileSync(
    file,
    JSON.stringify(
      {
        mode: MODE,
        provider: MODE === 'live' ? PROVIDER : null,
        finishedAt: new Date().toISOString(),
        metrics,
      },
      null,
      2,
    ) + '\n',
  );
  return file;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

export type App = { baseUrl: string; stop: () => Promise<void> };

/**
 * Start acme-shop with the given planted variants, on a free port or on
 * `port` (to restart the same host with a problem switched on: xray and
 * visual baselines are per host).
 */
export async function startApp(variants: readonly string[], port?: number): Promise<App> {
  port ??= await freePort();
  const child: ChildProcess = spawn(process.execPath, [path.join(appDir, 'server.mjs')], {
    env: { ...process.env, PORT: String(port), BENCH_VARIANTS: variants.join(',') },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('acme-shop did not start')), 10_000);
    child.stdout!.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('listening')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.on('exit', (code) => reject(new Error(`acme-shop exited ${code}`)));
  });
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    stop: () =>
      new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        child.kill();
      }),
  };
}

/**
 * A fresh Qaira project for one scenario, inside the app folder so
 * `@playwright/test` resolves from the app's node_modules. It holds the app's
 * tests, Playwright config and visual spec, and is initialised for `baseUrl`.
 */
export async function makeProject(name: string, baseUrl: string): Promise<string> {
  const dir = path.join(appDir, '.runs', `${name}-${Date.now()}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const entry of ['tests', 'playwright.config.ts', 'visual-spec.json']) {
    cpSync(path.join(appDir, entry), path.join(dir, entry), { recursive: true });
  }
  writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: `bench-${name}`, private: true, type: 'module' }),
  );
  runInit({ cwd: dir, nonInteractive: true, force: true });
  const quiet = { cwd: dir, verb: 'set' as const, quiet: true };
  await runConfig({ ...quiet, key: 'app.baseUrl', value: baseUrl });
  if (MODE === 'live') await runConfig({ ...quiet, key: 'llm.provider', value: PROVIDER });
  process.env['BASE_URL'] = baseUrl;
  // Generated API suites read their base URL from API_BASE_URL (write.api).
  process.env['API_BASE_URL'] = baseUrl;
  return dir;
}

/**
 * The model for a scenario: in replay, a mock answering with `answers` in
 * order; in live, undefined so the command uses the configured provider.
 */
export function modelFor(
  answers: ReadonlyArray<Record<string, unknown>>,
): MockLlmClient | undefined {
  if (MODE === 'live') return undefined;
  const llm = new MockLlmClient();
  for (const input of answers) {
    llm.enqueue({
      toolCalls: [{ id: `bench-${Math.random().toString(36).slice(2)}`, name: 'submit', input }],
    });
  }
  return llm;
}

/** Remove a scenario's project unless QAIRA_BENCH_KEEP is set (for debugging). */
export function cleanup(dir: string): void {
  if (process.env['QAIRA_BENCH_KEEP'] === undefined && existsSync(dir)) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/** Silence a command's terminal output while it runs. */
export async function quietly<T>(fn: () => Promise<T>): Promise<T> {
  const out = process.stdout.write.bind(process.stdout);
  const err = process.stderr.write.bind(process.stderr);
  process.stdout.write = (() => true) as typeof process.stdout.write;
  process.stderr.write = (() => true) as typeof process.stderr.write;
  try {
    return await fn();
  } finally {
    process.stdout.write = out;
    process.stderr.write = err;
  }
}
