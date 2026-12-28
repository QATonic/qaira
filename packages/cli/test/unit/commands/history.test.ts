import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditLogger, Storage, attestRunResults, recordReviewDecision } from '@qaira/runtime';
import { ulid } from '@qaira/shared';
import { parseSinceToIso, runHistory } from '../../../src/commands/history.js';
import { runInit } from '../../../src/commands/init.js';
import { ExitCode } from '../../../src/exit-codes.js';
import { sealFinishedWorkflow } from '../../../src/manifest-seal.js';

let tmpDir: string;
let storage: Storage;
let auditLogger: AuditLogger;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-history-cmd-'));
  runInit({ cwd: tmpDir, nonInteractive: true, force: true });
  storage = Storage.open(path.join(tmpDir, '.qaira', 'workflows.db'), {
    skipMigrations: true,
  });
  auditLogger = new AuditLogger(storage.db);
});

afterEach(() => {
  storage.close();
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/**
 * Seed N workflow rows + a single workflow.created audit entry per row
 * so the audit log has a valid chain we can verify against.
 */
function seedWorkflows(
  n: number,
  opts: { command?: string; status?: string; ageMinutes?: number } = {},
): string[] {
  const ids: string[] = [];
  const now = Date.now();
  for (let i = 0; i < n; i++) {
    const id = ulid();
    ids.push(id);
    const ts = new Date(now - (opts.ageMinutes ?? 0) * 60_000 - i * 1000).toISOString();
    storage.db
      .prepare(
        `INSERT INTO workflows
          (id, command, args_json, state, mode, status, blocked_reason,
           cost_tokens, cost_usd_cents, created_at, updated_at, finished_at)
         VALUES (?, ?, '{}', 'completed', 'LITE', ?, NULL, 100, 4, ?, ?, ?)`,
      )
      .run(id, opts.command ?? 'test', opts.status ?? 'succeeded', ts, ts, ts);
    auditLogger.append({
      workflowId: id,
      phase: 'ORCHESTRATION',
      skillId: null,
      event: 'workflow.created',
      payload: { command: opts.command ?? 'test' },
      actor: 'system',
    });
    auditLogger.append({
      workflowId: id,
      phase: 'ORCHESTRATION',
      skillId: null,
      event: 'workflow.completed',
      payload: {},
      actor: 'system',
    });
  }
  return ids;
}

// ── Argument validation ─────────────────────────────────────────────

describe('runHistory — argument validation', () => {
  it('rejects an uninitialised project (.qaira/ missing)', async () => {
    const otherDir = mkdtempSync(path.join(tmpdir(), 'qaira-hist-uninit-'));
    try {
      const result = await runHistory({ cwd: otherDir });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.history.not_initialized');
    } finally {
      rmSync(otherDir, { recursive: true, force: true });
    }
  });

  it('rejects an unparseable --since value', async () => {
    seedWorkflows(1);
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runHistory({
        cwd: tmpDir,
        storage,
        since: 'whenever',
      });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.history.bad_since');
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

describe('parseSinceToIso', () => {
  const now = new Date('2026-05-07T12:00:00Z');

  it.each([
    ['30s', '2026-05-07T11:59:30.000Z'],
    ['10m', '2026-05-07T11:50:00.000Z'],
    ['2h', '2026-05-07T10:00:00.000Z'],
    ['1d', '2026-05-06T12:00:00.000Z'],
    ['1w', '2026-04-30T12:00:00.000Z'],
  ])('parses %s relative to now', (input, expected) => {
    expect(parseSinceToIso(input, now)).toBe(expected);
  });

  it('returns null for unparseable input', () => {
    expect(parseSinceToIso('whenever')).toBeNull();
    expect(parseSinceToIso('-5m')).toBeNull();
    expect(parseSinceToIso('5')).toBeNull();
    expect(parseSinceToIso('5y')).toBeNull(); // year not supported
  });

  it('tolerates whitespace', () => {
    expect(parseSinceToIso(' 2h ', now)).toBe('2026-05-07T10:00:00.000Z');
  });
});

// ── Default list mode ───────────────────────────────────────────────

describe('runHistory — default list mode', () => {
  it('lists recent workflows with default limit=20', async () => {
    seedWorkflows(3);
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runHistory({ cwd: tmpDir, storage });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.workflows?.length).toBe(3);
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('respects --limit', async () => {
    seedWorkflows(5);
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runHistory({ cwd: tmpDir, storage, limit: 2 });
      expect(result.workflows?.length).toBe(2);
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('filters by --status', async () => {
    seedWorkflows(2, { status: 'succeeded' });
    seedWorkflows(1, { status: 'failed' });
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runHistory({ cwd: tmpDir, storage, status: 'failed' });
      expect(result.workflows?.length).toBe(1);
      expect(result.workflows?.[0]?.status).toBe('failed');
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('filters by --since', async () => {
    seedWorkflows(2, { ageMinutes: 0 }); // recent
    seedWorkflows(2, { ageMinutes: 60 * 24 * 2 }); // 2 days ago
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runHistory({ cwd: tmpDir, storage, since: '1h' });
      expect(result.workflows?.length).toBe(2);
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('renders a table with the documented columns in text mode', async () => {
    seedWorkflows(1);
    const lines: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      lines.push(typeof chunk === 'string' ? chunk : chunk.toString('utf-8'));
      return true;
    });
    try {
      await runHistory({ cwd: tmpDir, storage });
      const out = lines.join('');
      // F2: TESTS column between AGE and COST showing pass/fail rollup.
      expect(out).toMatch(/ID\s+COMMAND\s+STATUS\s+RESULT\s+AGE\s+TESTS\s+COST\s+TIME/);
      expect(out).toMatch(/test\s+completed\s+-\s/);
      expect(out).toContain('$0.04');
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  // F2: TESTS column rollup.
  it('shows a TESTS column with pass/fail/flake/skip rollup from the latest run', async () => {
    const [wid] = seedWorkflows(1);
    // Seed a runs row for this workflow.
    storage.db
      .prepare(
        `INSERT INTO runs (id, workflow_id, test_pattern, status, passed_count,
          failed_count, flaky_count, skipped_count, duration_ms, started_at, finished_at, artifacts_path)
         VALUES (?, ?, NULL, 'failed', 3, 2, 1, 0, 1234, ?, ?, '/tmp/x')`,
      )
      .run('01RUNAAAAAAAAAAAAAAAAAAAAA', wid, '2026-05-01T00:00:00Z', '2026-05-01T00:00:01Z');

    const lines: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      lines.push(typeof chunk === 'string' ? chunk : chunk.toString('utf-8'));
      return true;
    });
    try {
      await runHistory({ cwd: tmpDir, storage });
      const out = lines.join('');
      // Compact rollup: 3✓/2✗/1~
      expect(out).toMatch(/3✓\/2✗\/1~/);
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('shows "-" in the TESTS column for workflows without an associated run row', async () => {
    seedWorkflows(1); // generate-only workflow, no runs row
    const lines: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      lines.push(typeof chunk === 'string' ? chunk : chunk.toString('utf-8'));
      return true;
    });
    try {
      await runHistory({ cwd: tmpDir, storage });
      const out = lines.join('');
      // Should contain a `-` placeholder in the tests column region.
      // The "ago" relative-age contains a space so we match the
      // sub-string between the age and the cost columns directly.
      expect(out).toMatch(/ago\s+-\s+\$/);
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('emits NDJSON one workflow per line in --json mode', async () => {
    seedWorkflows(2);
    const lines: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      lines.push(typeof chunk === 'string' ? chunk : chunk.toString('utf-8'));
      return true;
    });
    try {
      await runHistory({ cwd: tmpDir, storage, json: true });
      const ndjson = lines.filter((l) => l.trim().length > 0);
      expect(ndjson.length).toBe(2);
      for (const line of ndjson) {
        const parsed = JSON.parse(line.trim()) as Record<string, unknown>;
        expect(parsed['command']).toBe('test');
        expect(parsed['status']).toBe('completed');
        expect(parsed['result']).toBeNull();
      }
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('renders "(no workflows)" on an empty store', async () => {
    const lines: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      lines.push(typeof chunk === 'string' ? chunk : chunk.toString('utf-8'));
      return true;
    });
    try {
      const result = await runHistory({ cwd: tmpDir, storage });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.workflows?.length).toBe(0);
      expect(lines.join('')).toContain('(no workflows)');
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// ── Defect 7: STATUS is the workflow, RESULT is the tests ───────────

describe('runHistory — workflow status vs test result', () => {
  const NOW = new Date('2026-10-15T12:00:00.000Z');

  function seedFixed(
    id: string,
    command: string,
    status: string,
    createdAt: string,
    run?: { status: string; passed: number; failed: number; flaky: number },
  ): void {
    const finishedAt = new Date(new Date(createdAt).getTime() + 30_000).toISOString();
    storage.db
      .prepare(
        `INSERT INTO workflows
          (id, command, args_json, state, mode, status, blocked_reason,
           cost_tokens, cost_usd_cents, created_at, updated_at, finished_at)
         VALUES (?, ?, '{}', 'completed', 'LITE', ?, NULL, 0, 0, ?, ?, ?)`,
      )
      .run(id, command, status, createdAt, finishedAt, finishedAt);
    if (run === undefined) return;
    storage.db
      .prepare(
        `INSERT INTO runs (id, workflow_id, test_pattern, status, passed_count,
          failed_count, flaky_count, skipped_count, duration_ms, started_at, finished_at, artifacts_path)
         VALUES (?, ?, NULL, ?, ?, ?, ?, 0, 1000, ?, ?, '/tmp/x')`,
      )
      .run(`${id}-RUN`, id, run.status, run.passed, run.failed, run.flaky, createdAt, finishedAt);
    // Recorded the way a real run is, so the table shows no "changed" marker.
    attestRunResults({
      db: storage.db,
      auditLogger,
      workflowId: id,
      runId: `${id}-RUN`,
      reason: 'run',
    });
  }

  function seedAll(): void {
    seedFixed('01K0000000000000000000000A', 'run', 'succeeded', '2026-10-15T11:55:00.000Z', {
      status: 'failed',
      passed: 2,
      failed: 2,
      flaky: 0,
    });
    seedFixed('01K0000000000000000000000B', 'run', 'succeeded', '2026-10-15T11:00:00.000Z', {
      status: 'passed',
      passed: 4,
      failed: 0,
      flaky: 0,
    });
    seedFixed('01K0000000000000000000000C', 'run', 'succeeded', '2026-10-15T10:00:00.000Z', {
      status: 'flaky',
      passed: 3,
      failed: 0,
      flaky: 1,
    });
    seedFixed('01K0000000000000000000000D', 'test', 'failed', '2026-10-14T12:00:00.000Z');
    seedFixed('01K0000000000000000000000E', 'explore', 'cancelled', '2026-10-13T12:00:00.000Z');
  }

  function capture(): { lines: string[]; restore: () => void } {
    const lines: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      lines.push(typeof chunk === 'string' ? chunk : chunk.toString('utf-8'));
      return true;
    });
    return { lines, restore: () => spy.mockRestore() };
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(NOW);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders a run with failures as completed / failed (snapshot)', async () => {
    seedAll();
    const out = capture();
    try {
      await runHistory({ cwd: tmpDir, storage });
    } finally {
      out.restore();
    }
    expect(out.lines.join('')).toBe(
      [
        'ID                          COMMAND   STATUS      RESULT   AGE         TESTS     COST     TIME',
        '01K0000000000000000000000A  run       completed   failed   5m ago      2✓/2✗     $0.00    30.0s',
        '01K0000000000000000000000B  run       completed   passed   1h ago      4✓        $0.00    30.0s',
        '01K0000000000000000000000C  run       completed   flaky    2h ago      3✓/1~     $0.00    30.0s',
        '01K0000000000000000000000D  test      failed      -        1d ago      -         $0.00    30.0s',
        '01K0000000000000000000000E  explore   aborted     -        2d ago      -         $0.00    30.0s',
        '',
      ].join('\n'),
    );
  });

  it('uses the same wording in --json', async () => {
    seedAll();
    const out = capture();
    let result: Awaited<ReturnType<typeof runHistory>>;
    try {
      result = await runHistory({ cwd: tmpDir, storage, json: true });
    } finally {
      out.restore();
    }
    const rows = out.lines
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as { id: string; status: string; result: string | null });
    expect(rows.map((r) => [r.status, r.result])).toEqual([
      ['completed', 'failed'],
      ['completed', 'passed'],
      ['completed', 'flaky'],
      ['failed', null],
      ['aborted', null],
    ]);
    // The result object (what `qaira --json history` serialises) matches.
    expect(result.workflows?.map((w) => [w.status, w.result])).toEqual(
      rows.map((r) => [r.status, r.result]),
    );
  });

  it('filters by the displayed status names', async () => {
    seedAll();
    const out = capture();
    try {
      const completed = await runHistory({ cwd: tmpDir, storage, status: 'completed' });
      expect(completed.workflows?.map((w) => w.id.at(-1))).toEqual(['A', 'B', 'C']);
      const aborted = await runHistory({ cwd: tmpDir, storage, status: 'aborted' });
      expect(aborted.workflows?.map((w) => w.id.at(-1))).toEqual(['E']);
    } finally {
      out.restore();
    }
  });
});

// ── --workflow=<id> mode ────────────────────────────────────────────

describe('runHistory — --workflow detail mode', () => {
  it('returns the audit chain for that workflow', async () => {
    const [id] = seedWorkflows(1);
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runHistory({ cwd: tmpDir, storage, workflowId: id });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.entries?.length).toBe(2);
      expect(result.entries?.map((e) => e.event)).toEqual([
        'workflow.created',
        'workflow.completed',
      ]);
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('emits NDJSON in --json + --workflow', async () => {
    const [id] = seedWorkflows(1);
    const lines: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      lines.push(typeof chunk === 'string' ? chunk : chunk.toString('utf-8'));
      return true;
    });
    try {
      await runHistory({ cwd: tmpDir, storage, workflowId: id, json: true });
      const ndjson = lines.filter((l) => l.trim().length > 0);
      expect(ndjson.length).toBe(2);
      for (const line of ndjson) {
        const parsed = JSON.parse(line.trim()) as Record<string, unknown>;
        expect(parsed['workflowId']).toBe(id);
      }
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// ── F6: --last shortcut ─────────────────────────────────────────────

describe('runHistory — --last shortcut', () => {
  it('resolves --last to the most recent workflow id', async () => {
    const ids = seedWorkflows(3);
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runHistory({ cwd: tmpDir, storage, last: true });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      // seedWorkflows assigns timestamps `now - i*1000` — so ids[0]
      // has the most-recent created_at. workflowsRepo.list returns
      // most-recent first, so --last picks ids[0].
      expect(result.entries?.length).toBeGreaterThan(0);
      const firstEntry = result.entries?.[0];
      expect(firstEntry?.workflowId).toBe(ids[0]);
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('emits the empty-workflows hint when --last is set but DB is empty', async () => {
    const lines: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      lines.push(typeof chunk === 'string' ? chunk : chunk.toString('utf-8'));
      return true;
    });
    try {
      const result = await runHistory({ cwd: tmpDir, storage, last: true });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(lines.join('')).toMatch(/no workflows yet/);
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('--workflow takes priority over --last when both are set', async () => {
    const ids = seedWorkflows(3);
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runHistory({
        cwd: tmpDir,
        storage,
        last: true,
        workflowId: ids[2]!, // ids[2] is the OLDEST per the seed timestamps
      });
      // Should have honoured the explicit --workflow (ids[2]), not
      // resolved --last (which would have picked ids[0], the most
      // recent by created_at).
      const firstEntry = result.entries?.[0];
      expect(firstEntry?.workflowId).toBe(ids[2]);
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// ── --verify mode ───────────────────────────────────────────────────

describe('runHistory — --verify mode', () => {
  it('reports valid chain on a clean DB', async () => {
    seedWorkflows(2);
    const lines: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      lines.push(typeof chunk === 'string' ? chunk : chunk.toString('utf-8'));
      return true;
    });
    try {
      const result = await runHistory({ cwd: tmpDir, storage, verify: true });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.verify?.valid).toBe(true);
      expect(result.verify?.totalChecked).toBe(4); // 2 workflows × 2 entries each
      expect(lines.join('')).toContain('✓ Chain verified');
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('catches a manually corrupted entry and returns USER_ERROR (1)', async () => {
    seedWorkflows(1);
    // Tamper with a payload — this changes the canonicalised input but
    // not the stored hash, so verifyChain should detect the mismatch.
    // The audit_log table has an append-only trigger (CLAUDE.md hard
    // rule §2), so simulate an adversary by dropping the trigger
    // before the UPDATE. This exercises the *exact* scenario verify
    // is designed to catch: someone with DB write access mutating
    // a row out-of-band.
    storage.db.exec('DROP TRIGGER audit_log_no_update');
    storage.db
      .prepare(
        'UPDATE audit_log SET payload_json = \'{"tampered":true}\' WHERE id = (SELECT id FROM audit_log ORDER BY id LIMIT 1)',
      )
      .run();

    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runHistory({ cwd: tmpDir, storage, verify: true });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.verify?.valid).toBe(false);
      expect(result.verify?.brokenAt).toBeDefined();
      expect(result.verify?.reason).toMatch(/hash mismatch|prev_hash mismatch/);
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('emits structured JSON in --verify --json', async () => {
    seedWorkflows(1);
    const lines: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      lines.push(typeof chunk === 'string' ? chunk : chunk.toString('utf-8'));
      return true;
    });
    try {
      await runHistory({ cwd: tmpDir, storage, verify: true, json: true });
      const out = lines.join('').trim();
      const parsed = JSON.parse(out) as Record<string, unknown>;
      expect(parsed['valid']).toBe(true);
      expect(parsed['totalChecked']).toBe(2);
      expect(typeof parsed['genesisHash']).toBe('string');
      expect(typeof parsed['latestHash']).toBe('string');
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// ── --export mode ───────────────────────────────────────────────────

describe('runHistory — --export mode', () => {
  it('writes JSONL with one audit entry per line', async () => {
    seedWorkflows(2);
    const exportPath = path.join(tmpDir, 'audit-export.jsonl');
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runHistory({
        cwd: tmpDir,
        storage,
        exportPath,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(existsSync(exportPath)).toBe(true);

      const contents = readFileSync(exportPath, 'utf-8');
      const lines = contents.split('\n').filter((l) => l.length > 0);
      expect(lines.length).toBe(4); // 2 workflows × 2 entries
      for (const line of lines) {
        const parsed = JSON.parse(line) as Record<string, unknown>;
        expect(typeof parsed['id']).toBe('string');
        expect(typeof parsed['hash']).toBe('string');
        expect(typeof parsed['prevHash']).toBe('string');
        expect(typeof parsed['workflowId']).toBe('string');
      }
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('creates parent directories if --export path is nested', async () => {
    seedWorkflows(1);
    const exportPath = path.join(tmpDir, 'subdir', 'nested', 'audit.jsonl');
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runHistory({ cwd: tmpDir, storage, exportPath });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(existsSync(exportPath)).toBe(true);
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('writes an empty file when there are no entries', async () => {
    const exportPath = path.join(tmpDir, 'empty-export.jsonl');
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runHistory({ cwd: tmpDir, storage, exportPath });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(existsSync(exportPath)).toBe(true);
      expect(readFileSync(exportPath, 'utf-8')).toBe('');
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// Live test: COST showed $0.00 for fix, a11y, snapshot and blocked workflows —
// only the orchestrator writes the row's cost, at a terminal transition. The
// audit log records every model call, so history totals cost from it.
describe('runHistory — cost from the audit log', () => {
  it('reports what a fix workflow spent though its row says 0', async () => {
    const [id] = seedWorkflows(1, { command: 'fix' });
    storage.db
      .prepare('UPDATE workflows SET cost_usd_cents = 0, cost_tokens = 0 WHERE id = ?')
      .run(id);
    auditLogger.append({
      workflowId: id!,
      phase: 'EXECUTION',
      skillId: 'heal.locator',
      event: 'model.called',
      payload: { attempt: 1 },
      modelCall: {
        model: 'claude-sonnet-4-6',
        inputTokens: 1000,
        outputTokens: 500,
        latencyMs: 10,
        costUsdCents: 37,
        retries: 0,
      },
      actor: 'agent',
    });
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runHistory({ cwd: tmpDir, storage });
      const row = result.workflows?.find((w) => w.id === id);
      expect(row?.cost).toEqual({ tokens: 1500, usdCents: 37 });
      expect(stdoutSpy.mock.calls.map((c) => String(c[0])).join('')).toContain('$0.37');
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

describe('runHistory --workflow <unknown id> (live test: exit 0)', () => {
  it('is a user error', async () => {
    const r = await runHistory({ cwd: tmpDir, storage, workflowId: '01NOTAREALWORKFLOW00000000' });
    expect(r.exitCode).toBe(ExitCode.USER_ERROR);
    expect(r.error?.code).toBe('qaira.history.workflow_not_found');
  });
});

// v0.6: a workflow whose process died stays "running" forever. history names
// it abandoned, says how to resume it, and --abandon closes it.
describe('runHistory — abandoned workflows', () => {
  function quiet<T>(fn: () => Promise<T>): Promise<{ result: T; out: string }> {
    const chunks: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
      chunks.push(String(c));
      return true;
    });
    return fn()
      .then((result) => ({ result, out: chunks.join('') }))
      .finally(() => spy.mockRestore());
  }

  it('lists a stalled running workflow as abandoned, with guidance', async () => {
    const [stale] = seedWorkflows(1, { status: 'running', ageMinutes: 45 });
    const [fresh] = seedWorkflows(1, { status: 'running', ageMinutes: 1 });
    const { result, out } = await quiet(() => runHistory({ cwd: tmpDir, storage }));
    const byId = new Map(result.workflows!.map((w) => [w.id, w.status]));
    expect(byId.get(stale!)).toBe('abandoned');
    expect(byId.get(fresh!)).toBe('running');
    expect(out).toMatch(/1 workflow\(s\) look abandoned/);
  });

  it('filters with --status abandoned', async () => {
    const [stale] = seedWorkflows(1, { status: 'running', ageMinutes: 45 });
    seedWorkflows(1, { status: 'running', ageMinutes: 1 });
    const { result } = await quiet(() => runHistory({ cwd: tmpDir, storage, status: 'abandoned' }));
    expect(result.workflows!.map((w) => w.id)).toEqual([stale]);
  });

  it('shows the resume command in the detail view', async () => {
    const [stale] = seedWorkflows(1, { status: 'running', ageMinutes: 45 });
    const { out } = await quiet(() => runHistory({ cwd: tmpDir, storage, workflowId: stale }));
    expect(out).toContain(`Resume: qaira test --workflow ${stale}`);
  });

  it('closes an abandoned workflow with --abandon and refuses an active one', async () => {
    const [stale] = seedWorkflows(1, { status: 'running', ageMinutes: 45 });
    const [fresh] = seedWorkflows(1, { status: 'running', ageMinutes: 1 });
    const closed = await quiet(() => runHistory({ cwd: tmpDir, storage, abandon: stale }));
    expect(closed.result.exitCode).toBe(ExitCode.SUCCESS);
    expect(closed.out).toMatch(/Closed workflow/);
    const refused = await quiet(() => runHistory({ cwd: tmpDir, storage, abandon: fresh }));
    expect(refused.result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(refused.result.error?.code).toBe('qaira.history.workflow_active');
    const rows = await quiet(() => runHistory({ cwd: tmpDir, storage }));
    expect(new Map(rows.result.workflows!.map((w) => [w.id, w.status])).get(stale!)).toBe(
      'aborted',
    );
  });
});

// v0.6: finished workflows are sealed with an artifact manifest, and
// history --verify catches files changed after the workflow finished.
describe('runHistory --verify — artifact manifests', () => {
  it('verifies a sealed manifest, then reports a tampered artifact', async () => {
    const [id] = seedWorkflows(1);
    const rel = path.join('.qaira', 'specs', id!, 'DesignSpec.json');
    const file = path.join(tmpDir, rel);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '{"scenarios":[]}\n');
    storage.db
      .prepare(
        `INSERT INTO artifacts (id, workflow_id, skill_id, type, path, content_hash, confidence, created_at)
         VALUES (?, ?, 'design.web', 'DesignSpec', ?, ?, 0.9, ?)`,
      )
      .run(
        ulid(),
        id,
        rel,
        createHash('sha256').update('{"scenarios":[]}\n').digest('hex'),
        new Date().toISOString(),
      );
    sealFinishedWorkflow(tmpDir, id!);
    const quiet = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const clean = await runHistory({ cwd: tmpDir, storage, verify: true });
      expect(clean.verify?.manifests).toMatchObject({ checked: 1, problems: [] });
      expect(clean.exitCode).toBe(ExitCode.SUCCESS);
      writeFileSync(file, '{"scenarios":["edited"]}\n');
      const tampered = await runHistory({ cwd: tmpDir, storage, verify: true });
      expect(tampered.exitCode).toBe(ExitCode.USER_ERROR);
      expect(tampered.verify?.manifests?.problems).toEqual([
        expect.objectContaining({ workflowId: id, kind: 'artifact_modified' }),
      ]);
    } finally {
      quiet.mockRestore();
    }
  });
});

// v0.6: review decisions are checked against their proposal and the audit log.
describe('runHistory --verify — review decisions', () => {
  it('verifies a recorded decision, then reports one changed in the database', async () => {
    const [id] = seedWorkflows(1);
    const record = recordReviewDecision({
      storage,
      auditLogger,
      workflowId: id!,
      kind: 'visual',
      subjectId: 'diff-1',
      summary: 'Visual change: home@desktop (1.50% changed)',
      proposal: { currentSha256: 'a' },
      decision: 'approved',
      decidedBy: 'human',
      actor: 'human',
    });
    const quiet = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const clean = await runHistory({ cwd: tmpDir, storage, verify: true });
      expect(clean.verify?.reviews).toMatchObject({ checked: 1, problems: [] });
      expect(clean.exitCode).toBe(ExitCode.SUCCESS);
      storage.db.exec('DROP TRIGGER review_records_decided_immutable');
      storage.db
        .prepare("UPDATE review_records SET decided_by = 'someone-else' WHERE id = ?")
        .run(record.id);
      const tampered = await runHistory({ cwd: tmpDir, storage, verify: true });
      expect(tampered.exitCode).toBe(ExitCode.USER_ERROR);
      expect(tampered.verify?.reviews?.problems).toEqual([
        expect.objectContaining({ recordId: record.id, kind: 'record_modified' }),
      ]);
    } finally {
      quiet.mockRestore();
    }
  });
});
