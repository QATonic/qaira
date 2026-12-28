#!/usr/bin/env node
/**
 * Qaira self-test (W10-T2).
 *
 * Drives the qaira CLI end-to-end against examples/sample-web-app and
 * examples/sample-openapi-spec. Runs in two tiers:
 *
 *   1. **Offline tier** (always runs):
 *      - Boots the sample server on a free port.
 *      - Hits every endpoint to confirm the sample is healthy.
 *      - Runs `qaira init` + `qaira doctor` + `qaira history --verify`
 *        against a temp project — no LLM calls.
 *      Exits 0 on success.
 *
 *   2. **Live-LLM tier** (opt-in via QAIRA_SELFTEST_LIVE=1 with a real
 *       ANTHROPIC_API_KEY):
 *      - Runs `qaira test` to design + write a Playwright spec for the
 *        login flow.
 *      - Verifies the spec file was generated and the audit chain is
 *        intact.
 *      Costs real LLM calls — gated to avoid surprise bills in CI.
 *
 * Why not always-on live: nightly real-LLM testing is budgeted at
 * $5/run per TestingStrategy.md §5.4, separate from the per-workflow
 * cost cap. This script is the trigger for that nightly suite — gating
 * via an env var keeps `pnpm self-test` safe to run any time.
 */

import { spawn, spawnSync } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { mkdtempSync, rmSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const sampleApp = path.join(repoRoot, 'examples', 'sample-web-app');
const cliBin = path.join(repoRoot, 'packages', 'cli', 'dist', 'index.js');

const verbose = process.argv.includes('--verbose');
const live = process.env['QAIRA_SELFTEST_LIVE'] === '1';
const hasApiKey = (process.env['ANTHROPIC_API_KEY'] ?? '').length > 0;

let exitCode = 0;
let serverProc = null;
let tmpDir = null;

function log(line) {
  process.stdout.write(`${line}\n`);
}
function step(name) {
  log(`\n→ ${name}`);
}
function ok(msg) {
  log(`  ✓ ${msg}`);
}
function fail(msg) {
  log(`  ✗ ${msg}`);
  exitCode = 1;
}

function findFreePort() {
  // node:net listen-on-0 trick.
  return new Promise((resolveFn, rejectFn) => {
    import('node:net')
      .then(({ createServer }) => {
        const s = createServer();
        s.unref?.();
        s.on('error', rejectFn);
        s.listen(0, () => {
          const addr = s.address();
          const port = typeof addr === 'object' && addr ? addr.port : 0;
          s.close(() => resolveFn(port));
        });
      })
      .catch(rejectFn);
  });
}

function httpGet(url) {
  return new Promise((resolveFn, rejectFn) => {
    const req = httpRequest(url, { method: 'GET' }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () =>
        resolveFn({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf-8') }),
      );
    });
    req.on('error', rejectFn);
    req.end();
  });
}

function httpJson(url, method, body) {
  return new Promise((resolveFn, rejectFn) => {
    const u = new URL(url);
    const data = body === undefined ? '' : JSON.stringify(body);
    const req = httpRequest(
      {
        hostname: u.hostname,
        port: u.port,
        path: `${u.pathname}${u.search}`,
        method,
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(data),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () =>
          resolveFn({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString('utf-8'),
          }),
        );
      },
    );
    req.on('error', rejectFn);
    if (data) req.write(data);
    req.end();
  });
}

async function waitForReady(url, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await httpGet(url);
      if (r.status > 0) return;
    } catch {
      // not ready yet
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`server not ready after ${timeoutMs}ms`);
}

function runCli(args, opts = {}) {
  const r = spawnSync(process.execPath, [cliBin, ...args], {
    cwd: opts.cwd ?? repoRoot,
    env: { ...process.env, NO_COLOR: '1' },
    encoding: 'utf-8',
    stdio: verbose ? 'inherit' : 'pipe',
  });
  return r;
}

async function bootSampleApp() {
  step('Boot sample-web-app');
  if (!existsSync(path.join(sampleApp, 'server.mjs'))) {
    throw new Error(`sample server not found at ${sampleApp}`);
  }
  const port = await findFreePort();
  serverProc = spawn(process.execPath, ['server.mjs'], {
    cwd: sampleApp,
    env: { ...process.env, PORT: String(port) },
    stdio: verbose ? 'inherit' : ['ignore', 'pipe', 'pipe'],
  });
  serverProc.on('exit', (code) => {
    if (verbose) log(`(server exited ${code})`);
  });
  const baseUrl = `http://localhost:${port}`;
  await waitForReady(`${baseUrl}/login.html`);
  ok(`sample app listening on ${baseUrl}`);
  return baseUrl;
}

async function exerciseSampleApi(baseUrl) {
  step('Exercise sample API');
  const email = `qaira+selftest+${Date.now()}@qaira.test`;
  const password = 'super-secret';

  // Health.
  const health = await httpGet(`${baseUrl}/api/health`);
  if (health.status !== 200) return fail(`health expected 200, got ${health.status}`);
  const healthBody = JSON.parse(health.body);
  if (healthBody.ok !== true) return fail(`health body missing ok=true: ${health.body}`);
  ok('GET /api/health → 200, ok=true');

  // Sign up.
  const signup = await httpJson(`${baseUrl}/api/signup`, 'POST', { email, password });
  if (signup.status !== 201) return fail(`signup expected 201, got ${signup.status}`);
  ok('POST /api/signup → 201');

  // Login.
  const login = await httpJson(`${baseUrl}/api/login`, 'POST', { email, password });
  if (login.status !== 200) return fail(`login expected 200, got ${login.status}`);
  ok('POST /api/login → 200');

  // Bad creds.
  const bad = await httpJson(`${baseUrl}/api/login`, 'POST', { email, password: 'wrong' });
  if (bad.status !== 401) return fail(`bad login expected 401, got ${bad.status}`);
  ok('POST /api/login (wrong password) → 401');

  // Add a todo.
  const add = await httpJson(`${baseUrl}/api/todos?email=${encodeURIComponent(email)}`, 'POST', {
    title: 'self-test todo',
  });
  if (add.status !== 201) return fail(`add todo expected 201, got ${add.status}`);
  ok('POST /api/todos → 201');

  // List the todo back.
  const list = await httpGet(`${baseUrl}/api/todos?email=${encodeURIComponent(email)}`);
  if (list.status !== 200) return fail(`list todos expected 200, got ${list.status}`);
  const parsed = JSON.parse(list.body);
  if (!Array.isArray(parsed.todos) || parsed.todos.length !== 1)
    return fail(`expected exactly 1 todo, got ${JSON.stringify(parsed)}`);
  ok('GET /api/todos → 200, 1 todo');
}

function exerciseQairaOffline() {
  step('Exercise qaira CLI (offline tier)');
  if (!existsSync(cliBin)) {
    fail(`CLI not built at ${cliBin} — run \`pnpm build\` first`);
    return;
  }
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-selftest-'));

  // qaira init
  const init = runCli(['init', '--non-interactive', '--force'], { cwd: tmpDir });
  if (init.status !== 0) return fail(`qaira init exit=${init.status}: ${init.stderr ?? ''}`);
  ok('qaira init');

  // qaira doctor (should be SUCCESS or warn-only on a fresh init)
  const doctor = runCli(['doctor'], { cwd: tmpDir });
  if (doctor.status !== 0 && doctor.status !== 1)
    return fail(`qaira doctor exit=${doctor.status}: ${doctor.stderr ?? ''}`);
  ok(`qaira doctor (exit=${doctor.status})`);

  // qaira history --verify on an empty audit
  const verify = runCli(['history', '--verify'], { cwd: tmpDir });
  if (verify.status !== 0) return fail(`qaira history --verify exit=${verify.status}`);
  if (!/Chain verified|valid/i.test(verify.stdout ?? ''))
    return fail(`history --verify did not report ok: ${verify.stdout}`);
  ok('qaira history --verify (empty chain → verified)');

  // qaira history (list mode, empty)
  const list = runCli(['history'], { cwd: tmpDir });
  if (list.status !== 0) return fail(`qaira history exit=${list.status}`);
  ok('qaira history (empty list)');

  // qaira config get mode (always present in a fresh init)
  const cfg = runCli(['config', 'get', 'mode'], { cwd: tmpDir });
  if (cfg.status !== 0) return fail(`qaira config get exit=${cfg.status}: ${cfg.stderr ?? ''}`);
  if (!/LITE|FULL|TRUST/.test(cfg.stdout ?? ''))
    return fail(`config get mode produced unexpected output: ${cfg.stdout}`);
  ok('qaira config get mode');

  // qaira mcp list (empty)
  const mcpList = runCli(['mcp', 'list'], { cwd: tmpDir });
  if (mcpList.status !== 0) return fail(`qaira mcp list exit=${mcpList.status}`);
  ok('qaira mcp list (empty)');

  // qaira review (no pending gates)
  const review = runCli(['review'], { cwd: tmpDir });
  if (review.status !== 0) return fail(`qaira review exit=${review.status}`);
  ok('qaira review (no pending gates)');
}

async function exerciseQairaLive(baseUrl) {
  step('Exercise qaira CLI (live-LLM tier)');
  if (!hasApiKey) {
    log('  ⚠ ANTHROPIC_API_KEY not set — skipping live tier');
    return;
  }

  const liveDir = mkdtempSync(path.join(tmpdir(), 'qaira-selftest-live-'));
  try {
    const init = runCli(['init', '--non-interactive', '--force'], { cwd: liveDir });
    if (init.status !== 0) return fail(`qaira init exit=${init.status}`);
    ok('qaira init');

    const test = runCli(
      [
        'test',
        '--non-interactive',
        '--base-url',
        baseUrl,
        'user can sign in with valid credentials',
      ],
      { cwd: liveDir },
    );
    if (test.status !== 0) return fail(`qaira test exit=${test.status}: ${test.stderr ?? ''}`);
    ok('qaira test (real LLM, design + write)');

    // Verify a spec file was generated.
    const testsDir = path.join(liveDir, 'tests');
    if (!existsSync(testsDir)) return fail('no tests/ directory after qaira test');
    const specs = readdirSync(testsDir).filter((f) => f.endsWith('.spec.ts'));
    if (specs.length === 0) return fail('no .spec.ts files generated');
    ok(`generated ${specs.length} spec file(s): ${specs.join(', ')}`);

    // Verify the Qaira header is present (CLAUDE.md hard rule §6).
    const first = readFileSync(path.join(testsDir, specs[0]), 'utf-8');
    if (!/Generated by Qaira/.test(first)) return fail(`spec missing Qaira header: ${specs[0]}`);
    ok('generated spec has Qaira-generated header');

    // Verify audit chain.
    const verify = runCli(['history', '--verify'], { cwd: liveDir });
    if (verify.status !== 0 || !/Chain verified|valid/i.test(verify.stdout ?? ''))
      return fail(`audit chain not valid after qaira test: ${verify.stdout}`);
    ok('qaira history --verify (post-test → verified)');
  } finally {
    rmSync(liveDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function main() {
  log(`Qaira self-test (${live ? 'live-LLM enabled' : 'offline tier only'})`);
  if (live && !hasApiKey) {
    log('⚠ QAIRA_SELFTEST_LIVE=1 but ANTHROPIC_API_KEY is empty — live tier will be skipped.');
  }

  let baseUrl = '';
  try {
    baseUrl = await bootSampleApp();
    await exerciseSampleApi(baseUrl);
    exerciseQairaOffline();
    if (live) await exerciseQairaLive(baseUrl);
  } catch (err) {
    fail(`fatal: ${err instanceof Error ? err.message : String(err)}`);
    if (verbose) console.error(err);
  } finally {
    if (serverProc && !serverProc.killed) {
      try {
        serverProc.kill('SIGTERM');
      } catch {
        /* ignore */
      }
    }
    if (tmpDir) {
      try {
        rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        /* ignore */
      }
    }
  }

  log(exitCode === 0 ? '\n✓ self-test PASSED' : '\n✗ self-test FAILED');
  process.exit(exitCode);
}

main();
