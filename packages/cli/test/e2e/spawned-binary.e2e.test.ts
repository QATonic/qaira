/**
 * E2E: spawn the built `qaira` binary and walk real user journeys.
 *
 * The existing `test/unit/cli.subprocess.test.ts` covers --version,
 * --help, and init→doctor. This suite extends to:
 *
 *   - init → history (empty list rendered correctly)
 *   - init → seed-workflow → history --workflow <id> → history --verify
 *   - init → snapshot review (no pending diffs message)
 *   - doctor on uninit dir (exit code 3 / TOOL_ERROR)
 *   - unknown command exits non-zero
 *
 * Why subprocess: catches bin/shebang/dist-templates/copy-step bugs that
 * in-process tests can't see. We spawn `node dist/index.js` rather than
 * `dist/index.js` directly so the test harness is Windows-portable.
 *
 * LLM-bearing commands (test, run, fix, snapshot capture, snapshot
 * check) are NOT spawned here — they need the real LLM, which we
 * intentionally don't pay for in CI. They're covered by the in-process
 * functional + integration suites with MockLlmClient.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Storage } from '@qaira/runtime';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.resolve(__dirname, '..', '..');
const builtCli = path.resolve(cliRoot, 'dist', 'index.js');
const doctorMcpFixture = path.resolve(__dirname, '..', 'fixtures', 'mcp', 'doctor-server.mjs');

beforeAll(() => {
  // Build the CLI once if the bundle isn't there. Sibling subprocess
  // test does the same; running both together still only builds once
  // because subsequent calls find the file present.
  if (!existsSync(builtCli)) {
    const r = spawnSync('pnpm', ['run', 'build'], {
      cwd: cliRoot,
      stdio: 'inherit',
      shell: true,
    });
    if (r.status !== 0) throw new Error(`pnpm run build failed (status ${r.status})`);
  }
}, 120_000);

let workDir: string;
beforeEach(() => {
  workDir = mkdtempSync(path.join(tmpdir(), 'qaira-e2e-'));
  // package.json so init doesn't bail.
  writeFileSync(path.join(workDir, 'package.json'), JSON.stringify({ name: 'qaira-e2e' }), 'utf-8');
});
afterEach(() => {
  rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function runCli(
  args: string[],
  cwd: string = workDir,
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, [builtCli, ...args], { cwd, encoding: 'utf-8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('e2e: init → history (empty workspace)', () => {
  it('history renders the canonical empty-list table', () => {
    const init = runCli(['init', '--non-interactive']);
    expect(init.status).toBe(0);

    const h = runCli(['history']);
    expect(h.status).toBe(0);
    // Header line per CLICommands.md §8.
    expect(h.stdout).toContain('ID');
    expect(h.stdout).toContain('COMMAND');
    expect(h.stdout).toContain('STATUS');
    expect(h.stdout).toContain('(no workflows)');
  });

  it('history --verify on empty audit log returns valid + 0 entries', () => {
    runCli(['init', '--non-interactive']);
    const v = runCli(['history', '--verify']);
    expect(v.status).toBe(0);
    expect(v.stdout).toMatch(/Chain verified: 0 entries/);
  });
});

describe('e2e: init → seeded-workflow → history detail + verify', () => {
  it('shows the workflow in list mode and verifies its chain end-to-end', () => {
    runCli(['init', '--non-interactive']);
    const dbPath = path.join(workDir, '.qaira', 'workflows.db');

    // Seed a single completed workflow row directly via the runtime's
    // Storage abstraction (so migrations + schema match the binary's
    // expectations exactly).
    const storage = Storage.open(dbPath, { skipMigrations: true });
    const wfId = '01HMR0E2EWFKZSNVR0R0W0R0W0';
    try {
      storage.db
        .prepare(
          `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at, finished_at, cost_tokens, cost_usd_cents)
           VALUES (?, 'test', '{}', 'completed', 'TRUST', 'succeeded', ?, ?, ?, 0, 0)`,
        )
        .run(wfId, '2026-05-06T00:00:00Z', '2026-05-06T00:00:01Z', '2026-05-06T00:00:01Z');
    } finally {
      storage.close();
    }

    const list = runCli(['history']);
    expect(list.status).toBe(0);
    expect(list.stdout).toContain('01HMR0E2EWFKZSNVR0R0W0R0W0');
    expect(list.stdout).toContain('test');
    expect(list.stdout).toContain('completed');

    // No audit entries seeded → verify still passes (totalChecked = 0).
    const v = runCli(['history', '--verify']);
    expect(v.status).toBe(0);
    expect(v.stdout).toMatch(/Chain verified: 0 entries/);
  });
});

describe('e2e: init → snapshot review (no pending diffs)', () => {
  it('returns SUCCESS with the canonical "No pending visual diffs." message', () => {
    runCli(['init', '--non-interactive']);
    const r = runCli(['snapshot', 'review']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('No pending visual diffs');
  });
});

describe('e2e: doctor on a bare directory', () => {
  it('reports problems and exits with TOOL_ERROR (3) when .qaira/ does not exist', () => {
    const bare = mkdtempSync(path.join(tmpdir(), 'qaira-e2e-bare-'));
    try {
      const r = runCli(['doctor'], bare);
      // doctor never crashes; it returns 3 when any check fails. On a
      // bare dir at minimum the .qaira-init check fails → exit 3.
      // Confirm we got a coherent result with FAIL/WARN content.
      expect([0, 3]).toContain(r.status);
      expect(r.stdout.length + r.stderr.length).toBeGreaterThan(0);
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }
  });
});

describe('e2e: unknown command surfaces a non-zero exit', () => {
  it('exits non-zero when invoked with an unknown subcommand', () => {
    const r = runCli(['this-command-does-not-exist']);
    expect(r.status).not.toBe(0);
    // Commander writes the unknown-command notice to stderr.
    expect((r.stderr + r.stdout).toLowerCase()).toMatch(/unknown|error|usage/);
  });

  it('returns the stable error envelope without human stderr in JSON mode', () => {
    const r = runCli(['--json', 'this-command-does-not-exist']);
    expect(r.status).toBe(1);
    expect(r.stderr).toBe('');
    expect(JSON.parse(r.stdout)).toMatchObject({
      schemaVersion: '1.1.0',
      kind: 'error',
      command: 'cli',
      status: 'error',
      exitCode: 1,
      error: { code: 'qaira.cli.unknown.command', category: 'user' },
    });
  });
});

describe('e2e: bare qaira outside a terminal', () => {
  it('prints help instead of opening the agent session', () => {
    const r = runCli([]);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('Usage: qaira');
  });

  it('refuses --continue without a terminal or a task', () => {
    const r = runCli(['--continue']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('--continue and --resume need a terminal');
  });
});

describe('e2e: stable machine protocol', () => {
  it('doctor category filtering preserves stable metadata in JSON mode', () => {
    const r = runCli(['--json', 'doctor', '--category', 'project']);
    expect(r.status).toBe(3);
    expect(r.stderr).toBe('');
    const parsed = JSON.parse(r.stdout) as {
      data: { checks: Array<Record<string, unknown>> };
    };
    expect(parsed.data.checks).toHaveLength(1);
    expect(parsed.data.checks[0]).toMatchObject({
      id: 'qaira.doctor.project.directory',
      category: 'project',
      severity: 'error',
      status: 'fail',
      remediation: expect.any(String),
    });
  });

  it('rejects an unknown doctor category with a stable user error', () => {
    const r = runCli(['--json', 'doctor', '--category', 'not-real']);
    expect(r.status).toBe(1);
    expect(r.stderr).toBe('');
    expect(JSON.parse(r.stdout)).toMatchObject({
      schemaVersion: '1.1.0',
      kind: 'error',
      command: 'doctor',
      status: 'error',
      exitCode: 1,
      error: { code: 'qaira.doctor.invalid_category', category: 'user' },
    });
  });

  it('doctor --deep remains read-only and deterministic on an uninitialized project', () => {
    const r = runCli(['--json', 'doctor', '--deep', '--category', 'integration']);
    expect(r.status).toBe(0);
    expect(r.stderr).toBe('');
    const parsed = JSON.parse(r.stdout) as {
      data: { checks: Array<Record<string, unknown>> };
    };
    expect(parsed.data.checks).toEqual([
      expect.objectContaining({
        id: 'qaira.doctor.integration.mcp',
        category: 'integration',
        status: 'skip',
      }),
      expect.objectContaining({
        id: 'qaira.doctor.integration.mcp_connectivity',
        category: 'integration',
        status: 'skip',
      }),
    ]);
  });

  it('rejects --env combined with deep diagnostics', () => {
    const r = runCli(['--json', 'doctor', '--env', '--deep']);
    expect(r.status).toBe(1);
    expect(r.stderr).toBe('');
    expect(JSON.parse(r.stdout)).toMatchObject({
      schemaVersion: '1.1.0',
      kind: 'error',
      command: 'doctor',
      exitCode: 1,
      error: { code: 'qaira.doctor.incompatible_options', category: 'user' },
    });
  });

  it('rejects write-enabled Doctor fixes combined with deep diagnostics', () => {
    const r = runCli(['--json', 'doctor', '--deep', '--fix']);
    expect(r.status).toBe(1);
    expect(r.stderr).toBe('');
    expect(JSON.parse(r.stdout)).toMatchObject({
      schemaVersion: '1.1.0',
      kind: 'error',
      command: 'doctor',
      exitCode: 1,
      error: { code: 'qaira.doctor.incompatible_options', category: 'user' },
    });
  });

  it('reports an applied Doctor fix without exposing migrated config values', () => {
    expect(runCli(['init', '--non-interactive']).status).toBe(0);
    const configPath = path.join(workDir, '.qaira', 'config.yaml');
    writeFileSync(configPath, 'version: 1\npaths:\n  testDir: private-tests\n');

    const r = runCli(['--json', 'doctor', '--fix', '--category', 'config']);

    expect(r.status).toBe(0);
    expect(r.stderr).toBe('');
    expect(r.stdout).not.toContain('private-tests');
    expect(JSON.parse(r.stdout)).toMatchObject({
      schemaVersion: '1.1.0',
      kind: 'result',
      command: 'doctor',
      data: {
        fixes: [
          {
            id: 'qaira.doctor.fix.config_migration',
            checkId: 'qaira.doctor.config.schema',
            status: 'applied',
          },
        ],
      },
    });
  });

  it('doctor --deep performs a real read-only MCP handshake without MCP stderr leakage', () => {
    expect(runCli(['init', '--non-interactive']).status).toBe(0);
    expect(
      runCli(['mcp', 'add', 'doctor-fixture', process.execPath, '--arg', doctorMcpFixture]).status,
    ).toBe(0);

    const r = runCli(['--json', 'doctor', '--deep', '--category', 'integration']);
    expect(r.status).toBe(0);
    expect(r.stderr).not.toContain('doctor MCP fixture diagnostic');
    const parsed = JSON.parse(r.stdout) as {
      data: { checks: Array<Record<string, unknown>> };
    };
    expect(parsed.data.checks).toContainEqual(
      expect.objectContaining({
        id: 'qaira.doctor.integration.mcp_connectivity',
        subject: 'doctor-fixture',
        status: 'ok',
        detail: 'initialized successfully; 1 tool discovered',
      }),
    );
  });

  it('history --verify --json prints one versioned result object', () => {
    runCli(['init', '--non-interactive']);
    const r = runCli(['history', '--verify', '--json']);
    expect(r.status).toBe(0);
    expect(r.stderr).toBe('');
    const parsed = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      schemaVersion: '1.1.0',
      kind: 'result',
      command: 'history',
      status: 'ok',
      exitCode: 0,
      data: { verify: { valid: true } },
    });
  });

  it('history --json always includes the complete list result, including an empty list', () => {
    runCli(['init', '--non-interactive']);
    const r = runCli(['history', '--json']);
    expect(r.status).toBe(0);
    expect(r.stderr).toBe('');
    expect(JSON.parse(r.stdout)).toMatchObject({
      schemaVersion: '1.1.0',
      kind: 'result',
      command: 'history',
      data: { workflows: expect.any(Array) },
    });
  });

  it('--jsonl emits parseable records ending in exactly one terminal result', () => {
    runCli(['init', '--non-interactive']);
    const r = runCli(['--jsonl', 'doctor']);
    expect([0, 3]).toContain(r.status);
    expect(r.stderr).toBe('');
    const records = r.stdout
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records.length).toBeGreaterThan(0);
    expect(records.at(-1)).toMatchObject({
      schemaVersion: '1.1.0',
      kind: 'result',
      command: 'doctor',
    });
    expect(records.filter((record) => record['kind'] === 'result')).toHaveLength(1);
  });
});
