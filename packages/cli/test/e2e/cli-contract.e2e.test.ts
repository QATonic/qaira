/**
 * E2E: the CLI's machine-output contract, through the built binary and real
 * pipes (Qaira 0.6.0 evaluation defects 003–006).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AuditLogger, Storage } from '@qaira/runtime';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.resolve(__dirname, '..', '..');
const builtCli = path.resolve(cliRoot, 'dist', 'index.js');

beforeAll(() => {
  if (!existsSync(builtCli)) {
    const r = spawnSync('pnpm', ['run', 'build'], { cwd: cliRoot, stdio: 'inherit', shell: true });
    if (r.status !== 0) throw new Error(`pnpm run build failed (status ${r.status})`);
  }
}, 120_000);

let workDir: string;
beforeEach(() => {
  workDir = mkdtempSync(path.join(tmpdir(), 'qaira-contract-'));
  writeFileSync(path.join(workDir, 'package.json'), JSON.stringify({ name: 'qaira-contract' }));
});
afterEach(() => {
  rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// spawnSync reads stdout through a pipe, as a CI step or `| jq` does.
function runCli(args: string[]): { status: number | null; stdout: string } {
  const r = spawnSync(process.execPath, [builtCli, ...args], {
    cwd: workDir,
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, ANTHROPIC_API_KEY: '', OPENAI_API_KEY: '' },
  });
  return { status: r.status, stdout: r.stdout };
}

const dbPath = (): string => path.join(workDir, '.qaira', 'workflows.db');

describe('e2e: CLI machine-output contract', () => {
  it('pipes a JSON result larger than 1 MiB whole (Qaira-005)', () => {
    expect(runCli(['init', '--non-interactive']).status).toBe(0);
    const workflowId = '01HMR0E2EBIGJS0NR0R0W0R0W0';
    const storage = Storage.open(dbPath(), { skipMigrations: true });
    try {
      storage.db
        .prepare(
          `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
           VALUES (?, 'test', '{}', 'completed', 'LITE', 'succeeded', ?, ?)`,
        )
        .run(workflowId, '2026-10-25T00:00:00Z', '2026-10-25T00:00:00Z');
      const audit = new AuditLogger(storage.db);
      for (let i = 0; i < 1500; i++) {
        audit.append({
          workflowId,
          phase: 'EXECUTION',
          skillId: 'perf.seeded',
          event: 'tool.called',
          payload: { index: i, filler: 'x'.repeat(900) },
          actor: 'system',
        });
      }
    } finally {
      storage.close();
    }
    const r = runCli(['history', '--workflow', workflowId, '--json']);
    expect(Buffer.byteLength(r.stdout)).toBeGreaterThan(1024 * 1024);
    const parsed = JSON.parse(r.stdout) as { data?: { entries?: unknown[] } };
    expect(parsed.data?.entries).toHaveLength(1500);
    expect(r.status).toBe(0);
  }, 120_000);

  it('rejects an unknown --type before starting a workflow (Qaira-004)', () => {
    expect(runCli(['init', '--non-interactive']).status).toBe(0);
    const r = runCli(['test', 'Example', '--type', 'banana', '--json']);
    expect(r.status).toBe(1);
    const parsed = JSON.parse(r.stdout) as { error?: { message?: string } };
    expect(parsed.error?.message).toMatch(/banana/);
    const storage = Storage.open(dbPath(), { skipMigrations: true });
    try {
      const { n } = storage.db.prepare('SELECT COUNT(*) AS n FROM workflows').get() as {
        n: number;
      };
      expect(n).toBe(0);
    } finally {
      storage.close();
    }
  });

  it('reports an unreadable database as a JSON error (Qaira-003)', () => {
    expect(runCli(['init', '--non-interactive']).status).toBe(0);
    writeFileSync(dbPath(), Buffer.from('this is not a sqlite database'.repeat(200)));
    const r = runCli(['mcp', 'list', '--json']);
    expect(r.status).not.toBe(0);
    const parsed = JSON.parse(r.stdout) as { error?: { code?: string } };
    expect(parsed.error?.code).toBe('qaira.mcp.storage_unreadable');
  });

  it.each([
    [['--json', 'xray', 'volatility', 'show', 'net.spec.ts::health']],
    [['xray', 'volatility', 'show', 'net.spec.ts::health', '--json']],
    [['--json', 'xray', 'volatility', 'reset', 'net.spec.ts::health']],
  ])('honours --json in nested xray commands: %j (Qaira-006)', (args) => {
    expect(runCli(['init', '--non-interactive']).status).toBe(0);
    const r = runCli(args);
    const parsed = JSON.parse(r.stdout) as { command?: string };
    expect(parsed.command).toMatch(/^xray\.volatility\./);
  });
});

describe('e2e: small CLI fixes (V6-26)', () => {
  it('accepts the workflow id positionally for evidence export', () => {
    expect(runCli(['init', '--non-interactive']).status).toBe(0);
    const r = runCli(['evidence', 'export', '01HMR0E2ENOSUCHW0RKF10W000', '--json']);
    const parsed = JSON.parse(r.stdout) as { error?: { code?: string } };
    // Reaches the lookup (unknown workflow), not the "id required" usage error.
    expect(parsed.error?.code).not.toBe('qaira.evidence.workflow_required');
  });

  it('keeps the unimplemented --suggestions out of history help', () => {
    const r = runCli(['history', '--help']);
    expect(r.stdout).not.toContain('--suggestions');
  });
});

describe('e2e: model configuration (V6-25)', () => {
  it('explains the model in use when llm.model is unset, and init writes no tiers', () => {
    expect(runCli(['init', '--non-interactive']).status).toBe(0);
    const r = runCli(['config', 'explain', 'llm.model', '--json']);
    expect(r.status).toBe(0);
    const parsed = JSON.parse(r.stdout) as {
      data?: { explanations?: Array<{ path: string; value: unknown; source: string }> };
    };
    expect(parsed.data?.explanations?.[0]).toMatchObject({
      path: 'llm.model',
      value: 'claude-sonnet-5-5',
      source: expect.stringContaining('anthropic default'),
    });
    const written = readFileSync(path.join(workDir, '.qaira', 'config.yaml'), 'utf-8');
    expect(written).not.toContain('tier1');
  });
});
