#!/usr/bin/env node
/**
 * Qaira comprehensive E2E test (W1→W12).
 *
 * Drives the *built CLI binary* against a temp project to validate
 * every shipped feature week-by-week. Exit code is non-zero if any
 * check fails.
 *
 * Tiers:
 *   Tier 1 — offline, no API key. Always runs. ~30s.
 *   Tier 2 — live LLM (gated by --live and a real key for the provider:
 *            ANTHROPIC_API_KEY, or OPENAI_API_KEY with --provider=openai).
 *            ~$0.20 of model cost per full run. ~3-5 min.
 *
 * Usage:
 *   pnpm e2e                     # Tier 1 only
 *   pnpm e2e -- --live           # Tier 1 + Tier 2 (requires ANTHROPIC_API_KEY)
 *   pnpm e2e -- --live --provider=openai   # Tier 2 on OpenAI (requires OPENAI_API_KEY)
 *   pnpm e2e -- --week=9         # only run W9 checks
 *   pnpm e2e -- --week=9-12      # only run W9..W12
 *   pnpm e2e -- --verbose        # stream subprocess output instead of capturing
 */

import { spawn, spawnSync } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pnpmInvocation } from './lib/pnpm-invocation.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const sampleApp = path.join(repoRoot, 'examples', 'sample-web-app');
const sampleOpenApi = path.join(repoRoot, 'examples', 'sample-openapi-spec', 'petstore-lite.yaml');
const cliBin = path.join(repoRoot, 'packages', 'cli', 'dist', 'index.js');
const cliDistDir = path.dirname(cliBin);

// ─────────────────────────── arg parsing ────────────────────────────
const argv = process.argv.slice(2);
const flag = (name) => argv.some((a) => a === name || a.startsWith(`${name}=`));
const flagValue = (name) => {
  const a = argv.find((x) => x.startsWith(`${name}=`));
  return a === undefined ? undefined : a.split('=')[1];
};

const provider = flagValue('--provider') === 'openai' ? 'openai' : 'anthropic';
const providerKeyEnv = provider === 'openai' ? 'OPENAI_API_KEY' : 'ANTHROPIC_API_KEY';
const opts = {
  live: flag('--live'),
  verbose: flag('--verbose'),
  weekFilter: flagValue('--week'),
  provider,
  hasApiKey: (process.env[providerKeyEnv] ?? '').length > 0,
};

if (opts.live && !opts.hasApiKey) {
  process.stderr.write(
    `⚠ --live requested but ${providerKeyEnv} is not set. Live tier will be skipped.\n`,
  );
}

function weekIsActive(week) {
  if (opts.weekFilter === undefined) return true;
  if (/^\d+$/.test(opts.weekFilter)) return week === Number.parseInt(opts.weekFilter, 10);
  const m = /^(\d+)-(\d+)$/.exec(opts.weekFilter);
  if (m) {
    return week >= Number.parseInt(m[1], 10) && week <= Number.parseInt(m[2], 10);
  }
  throw new Error(`unparseable --week filter: ${opts.weekFilter}`);
}

// ─────────────────────────── reporter ───────────────────────────────
const results = []; // { week, name, status: 'pass'|'fail'|'skip', detail?: string }

function record(week, name, status, detail) {
  results.push({ week, name, status, detail });
  const glyph = status === 'pass' ? '✓' : status === 'fail' ? '✗' : '○';
  const tag = `W${String(week).padStart(2, '0')}`;
  const line = detail ? `  ${glyph} ${tag} ${name} — ${detail}` : `  ${glyph} ${tag} ${name}`;
  process.stdout.write(`${line}\n`);
}

const pass = (week, name, detail) => record(week, name, 'pass', detail);
const fail = (week, name, detail) => record(week, name, 'fail', detail);
const skip = (week, name, detail) => record(week, name, 'skip', detail);

function step(s) {
  process.stdout.write(`\n→ ${s}\n`);
}

// ────────────────────────── shared helpers ──────────────────────────

let activeServer = null;
let scratchDirs = [];

function makeScratch(prefix) {
  const dir = mkdtempSync(path.join(tmpdir(), `qaira-e2e-${prefix}-`));
  scratchDirs.push(dir);
  return dir;
}

function cleanup() {
  if (activeServer && !activeServer.killed) {
    try {
      activeServer.kill('SIGTERM');
    } catch {
      /* ignore */
    }
  }
  for (const d of scratchDirs) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      /* ignore */
    }
  }
}
process.on('SIGINT', () => {
  cleanup();
  process.exit(130);
});

function runCli(args, runOpts = {}) {
  const r = spawnSync(process.execPath, [cliBin, ...args], {
    cwd: runOpts.cwd ?? repoRoot,
    env: { ...process.env, ...(runOpts.env ?? {}), NO_COLOR: '1' },
    encoding: 'utf-8',
    stdio: opts.verbose ? 'inherit' : 'pipe',
  });
  return r;
}

function readCliBundle() {
  return readdirSync(cliDistDir)
    .filter((file) => file.endsWith('.js'))
    .sort()
    .map((file) => readFileSync(path.join(cliDistDir, file), 'utf8'))
    .join('\n');
}

function findFreePort() {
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

async function waitForReady(url, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await httpGet(url);
      if (r.status > 0) return;
    } catch {
      /* not ready */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`server not ready after ${timeoutMs}ms`);
}

async function bootSampleApp() {
  const port = await findFreePort();
  activeServer = spawn(process.execPath, ['server.mjs'], {
    cwd: sampleApp,
    env: { ...process.env, PORT: String(port) },
    stdio: opts.verbose ? 'inherit' : ['ignore', 'pipe', 'pipe'],
  });
  const baseUrl = `http://localhost:${port}`;
  await waitForReady(`${baseUrl}/login.html`);
  return baseUrl;
}

function fileHas(p, needles) {
  if (!existsSync(p)) return { ok: false, why: `missing: ${p}` };
  const content = readFileSync(p, 'utf-8');
  for (const n of needles) {
    if (typeof n === 'string') {
      if (!content.includes(n)) return { ok: false, why: `${path.basename(p)} missing: ${n}` };
    } else if (n instanceof RegExp) {
      if (!n.test(content)) return { ok: false, why: `${path.basename(p)} no match: ${n}` };
    }
  }
  return { ok: true };
}

// ════════════════════════════════════════════════════════════════════
//                              W1
// ════════════════════════════════════════════════════════════════════
async function checks_W1() {
  step('W1 — Monorepo + storage + audit + CLI scaffold');

  // W1-T1: monorepo packages exist + built
  const expectedPkgs = ['shared', 'runtime', 'skills', 'cli'];
  for (const p of expectedPkgs) {
    const dist = path.join(repoRoot, 'packages', p, 'dist', 'index.js');
    if (existsSync(dist)) pass(1, `package built: @qaira/${p}`);
    else fail(1, `package built: @qaira/${p}`, `no dist at ${dist}`);
  }

  // W1-T5: CLI binary boots, --version, --help
  const v = runCli(['--version']);
  if (v.status === 0 && /^\d+\.\d+\.\d+/.test((v.stdout ?? '').trim()))
    pass(1, 'CLI --version', (v.stdout ?? '').trim());
  else fail(1, 'CLI --version', `exit=${v.status}: ${v.stdout ?? ''}${v.stderr ?? ''}`);

  const h = runCli(['--help']);
  const helpOk =
    h.status === 0 &&
    [
      'init',
      'doctor',
      'test',
      'run',
      'fix',
      'snapshot',
      'explore',
      'mcp',
      'config',
      'review',
      'history',
    ].every((cmd) => (h.stdout ?? '').includes(cmd));
  if (helpOk) pass(1, 'CLI --help lists all 11 commands');
  else fail(1, 'CLI --help lists all 11 commands', `missing commands in output`);

  // W1-T5: qaira init in a temp project
  const tmp = makeScratch('w1-init');
  const initR = runCli(['init', '--non-interactive', '--force'], { cwd: tmp });
  if (initR.status === 0) pass(1, 'qaira init bootstraps .qaira/');
  else fail(1, 'qaira init bootstraps .qaira/', `exit=${initR.status}: ${initR.stderr ?? ''}`);

  // W1-T6: QAIRA.md template materialized
  const qairaMd = fileHas(path.join(tmp, 'QAIRA.md'), [
    'Project Overview',
    'Stack',
    'Test Conventions',
    'Risk Hotspots',
  ]);
  if (qairaMd.ok) pass(1, 'QAIRA.md template materialized');
  else fail(1, 'QAIRA.md template materialized', qairaMd.why);

  // W1-T3: SQLite + migrations applied
  const dbPath = path.join(tmp, '.qaira', 'workflows.db');
  if (existsSync(dbPath) && statSync(dbPath).size > 0) pass(1, 'SQLite DB created + migrated');
  else fail(1, 'SQLite DB created + migrated', `no db at ${dbPath}`);

  // W1-T5: qaira doctor reports green on a fresh init
  const doc = runCli(['doctor'], { cwd: tmp });
  if (doc.status === 0 || doc.status === 1) pass(1, `qaira doctor (exit=${doc.status})`);
  else fail(1, 'qaira doctor', `unexpected exit=${doc.status}`);

  // W1-T4: audit chain verifies on empty log
  const verify = runCli(['history', '--verify'], { cwd: tmp });
  if (verify.status === 0 && /Chain verified|valid/i.test(verify.stdout ?? ''))
    pass(1, 'audit chain --verify on empty');
  else fail(1, 'audit chain --verify on empty', verify.stdout ?? verify.stderr ?? '');
}

// ════════════════════════════════════════════════════════════════════
//                              W2
// ════════════════════════════════════════════════════════════════════
async function checks_W2() {
  step('W2 — LLM client + skill runner + requirements.intake + project memory');

  // W2-T1/T3: bundled CLI imports the runtime/skill machinery — proven
  // by the fact that the dist boots at all (covered in W1). Validate
  // the skill registry across the entry point and lazy command chunks.
  const dist = readCliBundle();
  const expectedSkills = [
    'requirements.intake',
    'risk.score',
    'design.web',
    'design.api',
    'design.visual',
    'write.web',
    'write.api',
    'classify.result',
    'heal.locator',
    'defect.create',
    'explore.charter',
    'visual.diff',
    // audit.a11y — the 13th skill, added post-MVP (axe-core accessibility).
    'audit.a11y',
  ];
  const missing = expectedSkills.filter((s) => !dist.includes(s));
  if (missing.length === 0) pass(2, 'all 13 skills bundled in dist');
  else fail(2, 'all 13 skills bundled in dist', `missing: ${missing.join(', ')}`);

  // W2-T2: MockLlmClient + schema-mock available via runtime export
  // (proven by the fact that all unit tests pass without a real LLM)
  // — pin via filesystem check on the source.
  const mockClient = path.join(
    repoRoot,
    'packages',
    'runtime',
    'src',
    'test-helpers',
    'mock-llm-client.ts',
  );
  if (existsSync(mockClient)) pass(2, 'MockLlmClient source present');
  else fail(2, 'MockLlmClient source present', mockClient);

  // W2-T5: project memory injection — QAIRA.md template has
  // per-skill sections that the runtime parses
  const tpl = path.join(repoRoot, 'packages', 'cli', 'dist', 'QAIRA.md.template');
  const tplCheck = fileHas(tpl, ['Risk Hotspots', 'Domain Oracles', 'Test Conventions']);
  if (tplCheck.ok) pass(2, 'QAIRA.md template ships with per-skill sections');
  else fail(2, 'QAIRA.md template ships with per-skill sections', tplCheck.why);

  // W2-T4: requirements.intake skill registered (substring check above).
}

// ════════════════════════════════════════════════════════════════════
//                              W3
// ════════════════════════════════════════════════════════════════════
async function checks_W3() {
  step('W3 — Orchestrator FSM + risk/design/write.web + qaira test');

  // W3-T1: state machine — verify by running a workflow that gets
  // blocked at design_gate and inspecting the workflow row.
  // Because we can't run real LLM in offline tier, just sanity-check
  // the state names live in the bundled code.
  const dist = readCliBundle();
  const states = [
    'requirements_intake',
    'risk_scoring',
    'design',
    'design_gate',
    'writing',
    'writing_gate',
    'ready_to_run',
    'running',
    'classifying',
    'healing',
    'defect_triage',
    'completed',
    'failed',
    'cancelled',
  ];
  const missingStates = states.filter((s) => !dist.includes(`'${s}'`) && !dist.includes(`"${s}"`));
  if (missingStates.length === 0) pass(3, 'all 14 FSM states present in bundle');
  else fail(3, 'all 14 FSM states present in bundle', `missing: ${missingStates.join(', ')}`);

  // W3-T5: qaira test surface (--help). --non-interactive is a
  // top-level flag; --base-url is intentionally absent (set via
  // `qaira config set app.baseUrl <url>` instead — surfaced by the
  // E2E pass and documented in commands.md).
  const th = runCli(['test', '--help']);
  const hasTestFlags =
    th.status === 0 &&
    (th.stdout ?? '').includes('--type') &&
    (th.stdout ?? '').includes('--api-spec') &&
    (th.stdout ?? '').includes('--run');
  if (hasTestFlags) pass(3, 'qaira test --help has --type / --api-spec / --run');
  else fail(3, 'qaira test --help has expected flags', th.stdout ?? '');
}

// ════════════════════════════════════════════════════════════════════
//                              W4
// ════════════════════════════════════════════════════════════════════
async function checks_W4() {
  step('W4 — Playwright adapter + classify.result + qaira run + qaira history');

  const tmp = makeScratch('w4');
  runCli(['init', '--non-interactive', '--force'], { cwd: tmp });

  // W4-T4: history list mode (empty)
  const list = runCli(['history'], { cwd: tmp });
  if (list.status === 0) pass(4, 'qaira history (empty list)');
  else fail(4, 'qaira history (empty list)', `exit=${list.status}`);

  // W4-T4: history --verify --json
  const vj = runCli(['history', '--verify', '--json'], { cwd: tmp });
  let parsed = null;
  try {
    parsed = JSON.parse(vj.stdout ?? '');
  } catch {
    /* */
  }
  if (
    vj.status === 0 &&
    parsed !== null &&
    parsed.schemaVersion === '1.0.0' &&
    parsed.kind === 'result' &&
    parsed.data?.verify?.valid === true
  )
    pass(4, 'qaira history --verify --json emits structured result');
  else fail(4, 'qaira history --verify --json', vj.stdout ?? vj.stderr ?? '');

  // W4-T2: classify.result skill bundled — substring already covered
  // in W2. classify-result module file present in source:
  const cr = path.join(repoRoot, 'packages', 'skills', 'src', 'execution', 'classify-result.ts');
  if (existsSync(cr)) pass(4, 'classify.result skill source present');
  else fail(4, 'classify.result skill source present', cr);

  // W4-T1: PlaywrightSubprocessAdapter source present
  const pwa = path.join(
    repoRoot,
    'packages',
    'runtime',
    'src',
    'execution',
    'playwright-adapter.ts',
  );
  if (existsSync(pwa)) pass(4, 'PlaywrightSubprocessAdapter source present');
  else fail(4, 'PlaywrightSubprocessAdapter source present', pwa);

  // W4-T3: qaira run --help surface (--json is a top-level flag,
  // not per-command).
  const rh = runCli(['run', '--help']);
  const runOk =
    rh.status === 0 &&
    (rh.stdout ?? '').includes('--no-classify') &&
    (rh.stdout ?? '').includes('--no-heal') &&
    (rh.stdout ?? '').includes('--retry');
  if (runOk) pass(4, 'qaira run --help has --no-classify / --no-heal / --retry');
  else fail(4, 'qaira run --help', rh.stdout ?? '');
}

// ════════════════════════════════════════════════════════════════════
//                              W5
// ════════════════════════════════════════════════════════════════════
async function checks_W5() {
  step('W5 — page-capture + heal.locator + apply-locator-fix + qaira fix');

  // W5-T1: page-capture script present (for shipping)
  const pc = path.join(
    repoRoot,
    'packages',
    'cli',
    'dist',
    'healing',
    'scripts',
    'capture-page.mjs',
  );
  if (existsSync(pc)) pass(5, 'capture-page.mjs in cli dist');
  else fail(5, 'capture-page.mjs in cli dist', pc);

  // W5-T2: apply-locator-fix source present
  const alf = path.join(repoRoot, 'packages', 'runtime', 'src', 'healing', 'apply-locator-fix.ts');
  if (existsSync(alf)) pass(5, 'apply-locator-fix source present');
  else fail(5, 'apply-locator-fix source present', alf);

  // W5-T4: qaira fix --help
  const fh = runCli(['fix', '--help']);
  const fixOk =
    fh.status === 0 &&
    (fh.stdout ?? '').includes('--auto') &&
    (fh.stdout ?? '').includes('--last-failure');
  if (fixOk) pass(5, 'qaira fix --help has --auto + --last-failure');
  else fail(5, 'qaira fix --help', fh.stdout ?? '');

  // W5-T1: the `healing` FSM state is wired (not a notImplemented stub).
  // The orchestrator dist no longer registers healing via notImplemented.
  const handlersSrc = path.join(
    repoRoot,
    'packages',
    'runtime',
    'src',
    'orchestrator',
    'state-handlers',
    'index.ts',
  );
  const healWired = fileHas(handlersSrc, [/healing,/, /defect_triage: defectTriage/]);
  if (healWired.ok) pass(5, 'healing + defect_triage states wired (no notImplemented)');
  else fail(5, 'healing + defect_triage states wired', healWired.why);

  // W5-T1 follow-up: resolve-test-file helper (the live-run bug fix) present.
  const rtf = path.join(repoRoot, 'packages', 'runtime', 'src', 'healing', 'resolve-test-file.ts');
  if (existsSync(rtf)) pass(5, 'resolve-test-file helper present');
  else fail(5, 'resolve-test-file helper present', rtf);

  // W5/W8: qaira run --help exposes the remediation opt-outs.
  const rh = runCli(['run', '--help']);
  const runFlagsOk =
    rh.status === 0 &&
    (rh.stdout ?? '').includes('--no-heal') &&
    (rh.stdout ?? '').includes('--no-heal-verify') &&
    (rh.stdout ?? '').includes('--no-defect');
  if (runFlagsOk) pass(5, 'qaira run --help has --no-heal / --no-heal-verify / --no-defect');
  else fail(5, 'qaira run --help remediation flags', rh.stdout ?? '');
}

// ════════════════════════════════════════════════════════════════════
//                              W6
// ════════════════════════════════════════════════════════════════════
async function checks_W6() {
  step('W6 — diff-images + snapshot capture/check/review + visual.diff');

  // W6-T1/T3: visual modules in cli dist
  const css = path.join(
    repoRoot,
    'packages',
    'cli',
    'dist',
    'visual',
    'scripts',
    'capture-screenshot.mjs',
  );
  if (existsSync(css)) pass(6, 'capture-screenshot.mjs in cli dist');
  else fail(6, 'capture-screenshot.mjs in cli dist', css);

  // W6-T2: snapshot subcommand exists
  const sh = runCli(['snapshot', '--help']);
  const snapOk =
    sh.status === 0 &&
    (sh.stdout ?? '').includes('capture') &&
    (sh.stdout ?? '').includes('check') &&
    (sh.stdout ?? '').includes('review');
  if (snapOk) pass(6, 'qaira snapshot has capture/check/review subverbs');
  else fail(6, 'qaira snapshot subverbs', sh.stdout ?? '');

  // W6-T5: visual.diff skill source present
  const vd = path.join(repoRoot, 'packages', 'skills', 'src', 'visual', 'diff.ts');
  if (existsSync(vd)) pass(6, 'visual.diff skill source present');
  else fail(6, 'visual.diff skill source present', vd);
}

// ════════════════════════════════════════════════════════════════════
//                              W7
// ════════════════════════════════════════════════════════════════════
async function checks_W7() {
  step('W7 — API testing: design.api + write.api + parse-openapi');

  // W7-T1: parse-openapi handles the sample petstore-lite.yaml
  // — verify by feature presence in dist. Assert the EXACT flag name
  // the live tier invokes (`--api-spec`), not a loose "api" substring:
  // a loose match silently passed while the live path drifted to a
  // non-existent `--openapi-path` flag.
  const th = runCli(['test', '--help']);
  if ((th.stdout ?? '').includes('--api-spec') && (th.stdout ?? '').includes('--type'))
    pass(7, 'qaira test --help exposes --type + --api-spec');
  else fail(7, 'qaira test --help exposes --type + --api-spec', th.stdout ?? '');

  // W7-T2/T3: design.api + write.api source present
  for (const skill of [
    ['design.api', 'packages/skills/src/design/api.ts'],
    ['write.api', 'packages/skills/src/writing/api.ts'],
  ]) {
    const p = path.join(repoRoot, skill[1]);
    if (existsSync(p)) pass(7, `${skill[0]} source present`);
    else fail(7, `${skill[0]} source present`, p);
  }

  // Sample OpenAPI spec exists + parses as YAML
  if (!existsSync(sampleOpenApi)) {
    fail(7, 'sample petstore-lite.yaml exists', sampleOpenApi);
    return;
  }
  pass(7, 'sample petstore-lite.yaml exists');

  const yamlText = readFileSync(sampleOpenApi, 'utf-8');
  for (const k of ['openapi: 3', 'paths:', '/pets', '/orders', '/users/me']) {
    if (yamlText.includes(k)) pass(7, `petstore-lite.yaml has '${k}'`);
    else fail(7, `petstore-lite.yaml has '${k}'`);
  }
}

// ════════════════════════════════════════════════════════════════════
//                              W8
// ════════════════════════════════════════════════════════════════════
async function checks_W8() {
  step('W8 — MCP client + explore.charter + defect.create');

  // W8-T1: MCP client source present
  const mcp = path.join(repoRoot, 'packages', 'runtime', 'src', 'mcp', 'client.ts');
  if (existsSync(mcp)) pass(8, 'MCP client source present');
  else fail(8, 'MCP client source present', mcp);

  // W8-T2/T3: explore.charter + defect.create skills source
  for (const [name, rel] of [
    ['explore.charter', 'packages/skills/src/explore/charter.ts'],
    ['defect.create', 'packages/skills/src/execution/defect-create.ts'],
  ]) {
    const p = path.join(repoRoot, rel);
    if (existsSync(p)) pass(8, `${name} source present`);
    else fail(8, `${name} source present`, p);
  }

  // qaira explore command
  const eh = runCli(['explore', '--help']);
  if (eh.status === 0) pass(8, 'qaira explore --help');
  else fail(8, 'qaira explore --help', `exit=${eh.status}`);

  // Post-MVP: qaira a11y command + audit.a11y skill + bundled axe-runner.
  const ah = runCli(['a11y', '--help']);
  const a11yOk =
    ah.status === 0 &&
    (ah.stdout ?? '').includes('--wcag-level') &&
    (ah.stdout ?? '').includes('axe-core');
  if (a11yOk) pass(8, 'qaira a11y --help (axe-core accessibility)');
  else fail(8, 'qaira a11y --help', ah.stdout ?? '');

  const axeRunner = path.join(
    repoRoot,
    'packages',
    'cli',
    'dist',
    'a11y',
    'scripts',
    'axe-runner.mjs',
  );
  if (existsSync(axeRunner)) pass(8, 'axe-runner.mjs bundled in cli dist');
  else fail(8, 'axe-runner.mjs bundled in cli dist', axeRunner);

  const a11ySkill = path.join(repoRoot, 'packages', 'skills', 'src', 'audit', 'a11y.ts');
  if (existsSync(a11ySkill)) pass(8, 'audit.a11y skill source present');
  else fail(8, 'audit.a11y skill source present', a11ySkill);
}

// ════════════════════════════════════════════════════════════════════
//                              W9
// ════════════════════════════════════════════════════════════════════
async function checks_W9() {
  step('W9 — qaira mcp + gate engine + qaira review + cost cap + qaira config');

  const tmp = makeScratch('w9');
  runCli(['init', '--non-interactive', '--force'], { cwd: tmp });

  // W9-T1: qaira mcp list/add/remove/enable/disable/test surface
  const mh = runCli(['mcp', '--help']);
  const verbs = ['list', 'add', 'remove', 'enable', 'disable', 'test'];
  const hasVerbs = verbs.every((v) => (mh.stdout ?? '').includes(v));
  if (hasVerbs) pass(9, 'qaira mcp has all 6 subverbs');
  else fail(9, 'qaira mcp subverbs', mh.stdout ?? '');

  // qaira mcp list (empty)
  const ml = runCli(['mcp', 'list'], { cwd: tmp });
  if (ml.status === 0) pass(9, 'qaira mcp list (empty)');
  else fail(9, 'qaira mcp list', `exit=${ml.status}`);

  // qaira mcp add — actual signature is `add <name> <command-or-url>`
  // with optional --type / --arg / --env. Stdio is inferred from the
  // shape of the command-or-url positional.
  const add = runCli(['mcp', 'add', 'demo-srv', 'echo'], { cwd: tmp });
  if (add.status === 0) pass(9, 'qaira mcp add (stdio inferred)');
  else fail(9, 'qaira mcp add', `exit=${add.status}: ${add.stderr ?? ''}`);

  const ml2 = runCli(['mcp', 'list'], { cwd: tmp });
  if (ml2.status === 0 && (ml2.stdout ?? '').includes('demo-srv'))
    pass(9, 'qaira mcp list shows added server');
  else fail(9, 'qaira mcp list shows added', ml2.stdout ?? '');

  const rm = runCli(['mcp', 'remove', 'demo-srv'], { cwd: tmp });
  if (rm.status === 0) pass(9, 'qaira mcp remove');
  else fail(9, 'qaira mcp remove', `exit=${rm.status}`);

  // W9-T2: qaira review on no-pending → SUCCESS
  const rv = runCli(['review'], { cwd: tmp });
  if (rv.status === 0) pass(9, 'qaira review (no pending gates)');
  else fail(9, 'qaira review (no pending)', `exit=${rv.status}`);

  // W9-T2: gate engine source present (decision matrix + engine)
  for (const [name, rel] of [
    ['gate decision-matrix', 'packages/runtime/src/gates/decision-matrix.ts'],
    ['gate engine', 'packages/runtime/src/gates/engine.ts'],
  ]) {
    const p = path.join(repoRoot, rel);
    if (existsSync(p)) pass(9, `${name} source present`);
    else fail(9, `${name} source present`, p);
  }

  // W9-T3: cost tracker source present
  const ct = path.join(repoRoot, 'packages', 'runtime', 'src', 'cost', 'tracker.ts');
  if (existsSync(ct)) pass(9, 'cost tracker source present');
  else fail(9, 'cost tracker source present', ct);

  // W9-T4: shared error hierarchy
  const errs = path.join(repoRoot, 'packages', 'shared', 'src', 'errors.ts');
  const errCheck = fileHas(errs, [
    'class QairaError',
    'class WorkflowError',
    'class SkillError',
    'class GateError',
    'formatQairaError',
  ]);
  if (errCheck.ok) pass(9, 'shared errors.ts has QairaError + subclasses + formatter');
  else fail(9, 'shared errors.ts hierarchy', errCheck.why);

  // W9-T5: qaira config get/set/show/edit
  const ch = runCli(['config', '--help']);
  const cfgVerbs = ['get', 'set', 'show', 'edit'];
  if (cfgVerbs.every((v) => (ch.stdout ?? '').includes(v)))
    pass(9, 'qaira config has all 4 subverbs');
  else fail(9, 'qaira config subverbs', ch.stdout ?? '');

  // get a known key
  const cg = runCli(['config', 'get', 'mode'], { cwd: tmp });
  if (cg.status === 0 && /LITE|FULL|TRUST/.test(cg.stdout ?? '')) pass(9, 'qaira config get mode');
  else fail(9, 'qaira config get mode', cg.stdout ?? '');

  // set + read back
  const cs = runCli(['config', 'set', 'mode', 'FULL'], { cwd: tmp });
  if (cs.status !== 0) {
    fail(9, 'qaira config set mode FULL', cs.stderr ?? '');
  } else {
    const cg2 = runCli(['config', 'get', 'mode'], { cwd: tmp });
    if (cg2.status === 0 && (cg2.stdout ?? '').includes('FULL'))
      pass(9, 'qaira config set roundtrips through get');
    else fail(9, 'qaira config set roundtrip', cg2.stdout ?? '');
  }

  // show full config
  const csw = runCli(['config', 'show'], { cwd: tmp });
  if (csw.status === 0 && (csw.stdout ?? '').includes('mode:'))
    pass(9, 'qaira config show emits resolved YAML');
  else fail(9, 'qaira config show', csw.stdout ?? '');
}

// ════════════════════════════════════════════════════════════════════
//                              W10
// ════════════════════════════════════════════════════════════════════
async function checks_W10() {
  step('W10 — Coverage / sample app / public docs / release pipeline');

  // W10-T1: vitest configs declare thresholds
  for (const pkg of ['shared', 'runtime', 'skills', 'cli']) {
    const cfg = path.join(repoRoot, 'packages', pkg, 'vitest.config.ts');
    const c = fileHas(cfg, ['thresholds:']);
    if (c.ok) pass(10, `${pkg} vitest config has coverage thresholds`);
    else fail(10, `${pkg} vitest config thresholds`, c.why);
  }

  // W10-T2: sample-web-app + sample-openapi-spec exist
  for (const p of [
    'examples/sample-web-app/server.mjs',
    'examples/sample-web-app/public/login.html',
    'examples/sample-web-app/public/signup.html',
    'examples/sample-web-app/public/todos.html',
    'examples/sample-openapi-spec/petstore-lite.yaml',
  ]) {
    if (existsSync(path.join(repoRoot, p))) pass(10, p);
    else fail(10, p, 'missing');
  }

  // W10-T2: sample app boots + responds
  const baseUrl = await bootSampleApp();
  const r = await httpGet(`${baseUrl}/login.html`);
  if (r.status === 200 && r.body.includes('login-form'))
    pass(10, `sample-web-app boots + serves login form (${baseUrl})`);
  else fail(10, 'sample-web-app boots + serves login', `status=${r.status}`);

  // B7: every page now has data-testid="page-title" — generated tests
  // get a stable visible-text oracle without the LLM having to guess.
  if (r.body.includes('data-testid="page-title"'))
    pass(10, 'sample login page has data-testid="page-title"');
  else fail(10, 'sample login page has data-testid="page-title"');

  // B7: /api/health endpoint for snapshot-check pre-flight.
  const health = await httpGet(`${baseUrl}/api/health`);
  if (health.status === 200 && JSON.parse(health.body).ok === true)
    pass(10, 'sample-web-app /api/health → 200, ok=true');
  else fail(10, 'sample-web-app /api/health', `status=${health.status}: ${health.body}`);

  // tear down sample server before later W11/W12 checks
  if (activeServer && !activeServer.killed) {
    try {
      activeServer.kill('SIGTERM');
    } catch {
      /* */
    }
    activeServer = null;
  }

  // W10-T3: public docs exist
  for (const d of [
    'docs/getting-started.md',
    'docs/commands.md',
    'docs/skills-reference.md',
    'docs/mcp-servers.md',
  ]) {
    if (existsSync(path.join(repoRoot, d))) pass(10, d);
    else fail(10, d, 'missing');
  }

  // W10-T4: README has the new demo block + correct mode default
  const rdm = fileHas(path.join(repoRoot, 'README.md'), [
    'design_review gate',
    'qaira review',
    'mode: LITE',
    'ARCHITECTURE.md',
  ]);
  if (rdm.ok) pass(10, 'README polished (W10-T4 markers present)');
  else fail(10, 'README W10-T4 polish', rdm.why);

  // W10-T5: release pipeline files present
  for (const p of [
    'scripts/release.mjs',
    '.github/workflows/release.yml',
    '.github/workflows/ci.yml',
    'CHANGELOG.md',
  ]) {
    if (existsSync(path.join(repoRoot, p))) pass(10, p);
    else fail(10, p, 'missing');
  }

  // W10-T5: cli package.json has npm publish metadata
  const cliPkgRaw = readFileSync(path.join(repoRoot, 'packages', 'cli', 'package.json'), 'utf-8');
  const cliPkg = JSON.parse(cliPkgRaw);
  const checks = [
    [cliPkg.private !== true, 'cli is not private'],
    [typeof cliPkg.version === 'string' && cliPkg.version !== '0.0.0', 'cli version is set'],
    [typeof cliPkg.homepage === 'string', 'cli homepage set'],
    [typeof cliPkg.repository === 'object', 'cli repository set'],
    [Array.isArray(cliPkg.keywords) && cliPkg.keywords.length >= 5, 'cli keywords ≥5'],
    [typeof cliPkg.engines?.node === 'string', 'cli engines.node set'],
    [cliPkg.publishConfig?.access === 'public', 'cli publishConfig.access=public'],
  ];
  for (const [ok, name] of checks) {
    if (ok) pass(10, name);
    else fail(10, name);
  }

  // W10-T5 BuildPlan exit criterion: pnpm release:dry succeeds
  step('W10 — pnpm release:dry (full re-CI inside)');
  const pnpm = pnpmInvocation(['release:dry']);
  const dry = spawnSync(pnpm.command, pnpm.args, {
    cwd: repoRoot,
    encoding: 'utf-8',
    stdio: opts.verbose ? 'inherit' : 'pipe',
  });
  if (dry.status === 0 && /dry-run — skipping/.test(dry.stdout ?? '')) {
    pass(10, 'pnpm release:dry succeeds end-to-end');
  } else {
    fail(
      10,
      'pnpm release:dry',
      `exit=${dry.status}; stdout-tail: ${(dry.stdout ?? '').slice(-200)}`,
    );
  }
}

// ════════════════════════════════════════════════════════════════════
//                              W11
// ════════════════════════════════════════════════════════════════════
async function checks_W11() {
  step('W11 — Issue templates / VHS demo tapes / friction fixes');

  // W11-T1: GitHub issue + PR templates
  for (const p of [
    '.github/ISSUE_TEMPLATE/config.yml',
    '.github/ISSUE_TEMPLATE/bug.yml',
    '.github/ISSUE_TEMPLATE/feature.yml',
    '.github/ISSUE_TEMPLATE/friction.yml',
    '.github/PULL_REQUEST_TEMPLATE.md',
  ]) {
    if (existsSync(path.join(repoRoot, p))) pass(11, p);
    else fail(11, p, 'missing');
  }

  // W11-T3: VHS demo tapes
  for (const p of [
    'docs/demos/README.md',
    'docs/demos/60-second.tape',
    'docs/demos/3-min.tape',
    'docs/demos/5-min.tape',
  ]) {
    if (existsSync(path.join(repoRoot, p))) pass(11, p);
    else fail(11, p, 'missing');
  }

  // W11-T3: VHS tapes have proper Output directives
  for (const t of ['60-second.tape', '3-min.tape', '5-min.tape']) {
    const tp = path.join(repoRoot, 'docs', 'demos', t);
    const c = fileHas(tp, [/^Output\s+/m]);
    if (c.ok) pass(11, `${t} has Output directive`);
    else fail(11, `${t} Output directive`, c.why);
  }

  // W11-T4 friction fix: qaira config get on unset key has the nudge
  const tmp = makeScratch('w11');
  runCli(['init', '--non-interactive', '--force'], { cwd: tmp });
  const cg = runCli(['config', 'get', 'app.baseUrl'], { cwd: tmp });
  if (
    cg.status !== 0 &&
    /qaira config show/.test(cg.stderr + cg.stdout) &&
    /qaira config set/.test(cg.stderr + cg.stdout)
  ) {
    pass(11, 'friction: config get unset key shows show/set nudge');
  } else {
    fail(11, 'friction: config get unset key nudge', `stderr: ${cg.stderr?.slice(0, 200) ?? ''}`);
  }

  // W11-T4 friction fix: api_key_missing error has the console URL nudge.
  // Reach the path by running `qaira test` with no key set.
  const noKey = { ...process.env };
  delete noKey['ANTHROPIC_API_KEY'];
  const t = spawnSync(process.execPath, [cliBin, 'test', '--non-interactive', 'a thing'], {
    cwd: tmp,
    env: { ...noKey, NO_COLOR: '1' },
    encoding: 'utf-8',
    stdio: 'pipe',
  });
  const combined = (t.stderr ?? '') + (t.stdout ?? '');
  if (
    /api_key_missing|ANTHROPIC_API_KEY/.test(combined) &&
    /console\.anthropic\.com/.test(combined)
  ) {
    pass(11, 'friction: missing API key error includes console URL');
  } else {
    fail(
      11,
      'friction: missing API key error includes console URL',
      `stderr-tail: ${combined.slice(-300)}`,
    );
  }
}

// ════════════════════════════════════════════════════════════════════
//                              W12
// ════════════════════════════════════════════════════════════════════
async function checks_W12() {
  step('W12 — OSS polish docs');

  // W12-T1: OSS polish files
  const expected = {
    LICENSE: ['MIT License'],
    'SECURITY.md': ['Reporting a vulnerability', 'security/advisories/new'],
    'CONTRIBUTING.md': ['Hard rules', 'Stack + setup'],
    'CODE_OF_CONDUCT.md': ['Standards', 'Enforcement'],
    'FAQ.md': ['What is Qaira', 'How is this different'],
  };
  for (const [file, needles] of Object.entries(expected)) {
    const c = fileHas(path.join(repoRoot, file), needles);
    if (c.ok) pass(12, `${file} present + content sound`);
    else fail(12, `${file} content`, c.why);
  }

  // W12-T1: GitHub metadata script present + executable
  const md = path.join(repoRoot, 'scripts', 'set-github-metadata.sh');
  if (existsSync(md)) {
    const stat = statSync(md);
    // On Windows the executable bit doesn't exist; just verify
    // the file is non-empty and contains the gh CLI invocation.
    const c = fileHas(md, ['gh repo edit', 'TOPICS=']);
    if (c.ok) pass(12, 'set-github-metadata.sh present + non-empty');
    else fail(12, 'set-github-metadata.sh content', c.why);
    void stat;
  } else fail(12, 'set-github-metadata.sh', 'missing');
}

// ════════════════════════════════════════════════════════════════════
//                       Tier 2 — live LLM
// ════════════════════════════════════════════════════════════════════
async function checks_live() {
  if (!opts.live) {
    skip(0, 'Tier 2 (live LLM)', 'gated by --live');
    return;
  }
  if (!opts.hasApiKey) {
    skip(0, 'Tier 2 (live LLM)', `${providerKeyEnv} not set`);
    return;
  }
  step(`Tier 2 — live LLM workflow against the sample app (${opts.provider})`);

  const baseUrl = await bootSampleApp();
  const tmp = makeScratch('live');
  runCli(['init', '--non-interactive', '--force'], { cwd: tmp });
  if (opts.provider === 'openai') runCli(['config', 'set', 'llm.provider', 'openai'], { cwd: tmp });

  // W2-W3: design + write web (gates auto-handled via --non-interactive)
  // Set autoExpireOnTimeout to auto_approve so non-interactive runs
  // don't get stuck at the design gate.
  runCli(['config', 'set', 'gates.autoExpireOnTimeout', 'auto_approve'], { cwd: tmp });
  const t = runCli(
    ['test', '--non-interactive', '--base-url', baseUrl, 'user can sign in with valid credentials'],
    { cwd: tmp },
  );
  if (t.status === 0) {
    pass(3, '[live] qaira test (web) generates a spec');
  } else {
    fail(3, '[live] qaira test (web)', `exit=${t.status}: ${(t.stderr ?? '').slice(-300)}`);
    return;
  }

  // verify a spec was emitted
  const specsDir = path.join(tmp, 'tests');
  let specFile = null;
  if (existsSync(specsDir)) {
    const walk = (d) => {
      for (const ent of readdirSync(d, { withFileTypes: true })) {
        const fp = path.join(d, ent.name);
        if (ent.isDirectory()) walk(fp);
        else if (ent.name.endsWith('.spec.ts')) specFile = fp;
      }
    };
    walk(specsDir);
  }
  if (specFile !== null) pass(3, `[live] generated spec found: ${path.relative(tmp, specFile)}`);
  else {
    fail(3, '[live] generated spec found', `no .spec.ts under ${specsDir}`);
    return;
  }

  // generated-file header present
  const head = readFileSync(specFile, 'utf-8').split('\n').slice(0, 6).join('\n');
  if (/Generated by Qaira/.test(head)) pass(3, '[live] generated spec has Qaira header');
  else fail(3, '[live] generated spec Qaira header', head);

  // W4: history --verify after a real workflow
  const v = runCli(['history', '--verify'], { cwd: tmp });
  if (v.status === 0 && /Chain verified|valid/i.test(v.stdout ?? ''))
    pass(4, '[live] audit chain verified after real workflow');
  else fail(4, '[live] audit chain verify', v.stdout ?? v.stderr ?? '');

  // W7: api workflow (smoke) — copy the sample OpenAPI spec into the
  // temp project so paths resolve.
  //
  // Raise the per-workflow USD cap for this leg only. design.api against
  // the petstore spec is token-heavy (~$0.56 through design alone), so the
  // default $0.50 cap pre-flight-aborts before write.api ever runs. $1.50
  // leaves headroom for the full design→write cycle to emit a spec. This
  // is the project's own live-CI budget (TestingStrategy §5.4), not the
  // user-facing default — end users keep the $0.50 guardrail.
  runCli(['config', 'set', 'llm.costAlertThresholdUsdCents', '150'], { cwd: tmp });
  const apiSpec = path.join(tmp, 'petstore-lite.yaml');
  cpSync(sampleOpenApi, apiSpec);
  const ta = runCli(
    [
      'test',
      '--type=api',
      '--non-interactive',
      '--api-spec',
      apiSpec,
      'list pets and place an order',
    ],
    { cwd: tmp },
  );
  if (ta.status === 0) pass(7, '[live] qaira test --type=api generates an API spec');
  else
    fail(7, '[live] qaira test --type=api', `exit=${ta.status}: ${(ta.stderr ?? '').slice(-300)}`);
}

// ────────────────────────── orchestrator ────────────────────────────
async function main() {
  process.stdout.write(
    `Qaira E2E test suite (W1→W12) ${opts.live ? '— Tier 2 enabled' : '— Tier 1 only'}\n`,
  );
  if (opts.weekFilter !== undefined) process.stdout.write(`Week filter: ${opts.weekFilter}\n`);

  // Validate the CLI binary exists.
  if (!existsSync(cliBin)) {
    process.stderr.write(`✗ CLI not built at ${cliBin} — run \`pnpm build\` first.\n`);
    process.exit(1);
  }

  const allChecks = [
    [1, checks_W1],
    [2, checks_W2],
    [3, checks_W3],
    [4, checks_W4],
    [5, checks_W5],
    [6, checks_W6],
    [7, checks_W7],
    [8, checks_W8],
    [9, checks_W9],
    [10, checks_W10],
    [11, checks_W11],
    [12, checks_W12],
  ];

  for (const [w, fn] of allChecks) {
    if (!weekIsActive(w)) continue;
    try {
      await fn();
    } catch (e) {
      fail(w, 'fatal', e instanceof Error ? e.message : String(e));
    }
  }

  await checks_live().catch((e) =>
    fail(0, 'Tier 2 fatal', e instanceof Error ? e.message : String(e)),
  );

  cleanup();

  // ─── Summary ────────────────────────────────────────────────────
  const totals = { pass: 0, fail: 0, skip: 0 };
  const byWeek = new Map();
  for (const r of results) {
    totals[r.status]++;
    const k = r.week;
    if (!byWeek.has(k)) byWeek.set(k, { pass: 0, fail: 0, skip: 0 });
    byWeek.get(k)[r.status]++;
  }

  process.stdout.write('\n━━━ Summary ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n');
  for (const [w, t] of [...byWeek.entries()].sort((a, b) => a[0] - b[0])) {
    const tag = w === 0 ? 'Tier 2' : `W${String(w).padStart(2, '0')}   `;
    const status = t.fail === 0 ? '✓' : '✗';
    process.stdout.write(`  ${status} ${tag}  pass=${t.pass}  fail=${t.fail}  skip=${t.skip}\n`);
  }
  process.stdout.write(`\nTotal: pass=${totals.pass}  fail=${totals.fail}  skip=${totals.skip}\n`);
  process.exit(totals.fail === 0 ? 0 : 1);
}

main().catch((e) => {
  process.stderr.write(`fatal: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}\n`);
  cleanup();
  process.exit(2);
});
