/**
 * Defect 4: every command behaves predictably when no API key is set.
 *
 * Commands that do useful work without the model (run, snapshot check, a11y)
 * print one "AI step skipped" warning and exit by their deterministic result.
 * Commands that cannot work without it (test, fix, explore, review with a
 * pending gate) stop before doing any work and exit 4. None exits 5.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PNG } from 'pngjs';
import { parse as yamlParse, stringify as yamlStringify } from 'yaml';
import {
  AuditLogger,
  GatesRepository,
  PlaywrightSubprocessAdapter,
  Storage,
  type AxeFinding,
} from '@qaira/runtime';
import { ulid } from '@qaira/shared';
import { runA11y } from '../../../src/commands/a11y.js';
import { runExplore } from '../../../src/commands/explore.js';
import { runFix } from '../../../src/commands/fix.js';
import { runInit } from '../../../src/commands/init.js';
import { runReview } from '../../../src/commands/review.js';
import { exitCodeForOutcome, runRun } from '../../../src/commands/run.js';
import { runSnapshotCheck } from '../../../src/commands/snapshot.js';
import { runTest } from '../../../src/commands/test.js';
import { ExitCode } from '../../../src/exit-codes.js';
import { isLlmKeyError, llmKeyCheck } from '../../../src/llm.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixtures = path.resolve(here, '../../../../runtime/test/fixtures');
const WARNING = 'AI step skipped: no API key for provider anthropic';
const KEY_VARS = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'QAIRA_STUB_REAL_BAND',
  'QAIRA_STUB_REAL_COLOR',
];

let cwd: string;
let storage: Storage;
let savedEnv: Record<string, string | undefined>;
let stderr: string;
let stdoutSpy: ReturnType<typeof vi.spyOn>;
let stderrSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  savedEnv = Object.fromEntries(KEY_VARS.map((k) => [k, process.env[k]]));
  delete process.env['ANTHROPIC_API_KEY'];
  delete process.env['OPENAI_API_KEY'];
  cwd = mkdtempSync(path.join(tmpdir(), 'qaira-nokey-'));
  runInit({ cwd, nonInteractive: true, force: true });
  const cfgPath = path.join(cwd, '.qaira', 'config.yaml');
  const cfg = (yamlParse(readFileSync(cfgPath, 'utf-8')) ?? {}) as Record<string, unknown>;
  cfg['app'] = { baseUrl: 'https://example.com' };
  writeFileSync(cfgPath, yamlStringify(cfg));
  storage = Storage.open(path.join(cwd, '.qaira', 'workflows.db'), { skipMigrations: true });
  stderr = '';
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
    stderr += typeof chunk === 'string' ? chunk : chunk.toString();
    return true;
  });
});

afterEach(() => {
  stdoutSpy.mockRestore();
  stderrSpy.mockRestore();
  storage.close();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function workflowCount(): number {
  return (storage.db.prepare('SELECT COUNT(*) AS n FROM workflows').get() as { n: number }).n;
}

function mockPlaywrightAdapter(report: string, exit: number): PlaywrightSubprocessAdapter {
  const adapter = new PlaywrightSubprocessAdapter({
    storage,
    auditLogger: new AuditLogger(storage.db),
  });
  const original = adapter.run.bind(adapter);
  adapter.run = async (o) => {
    const env = {
      QAIRA_MOCK_PLAYWRIGHT_REPORT: path.join(fixtures, 'playwright', report),
      QAIRA_MOCK_PLAYWRIGHT_EXIT: String(exit),
      QAIRA_MOCK_PLAYWRIGHT_OUTPUT_MODE: 'file',
    };
    const prev = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    try {
      return await original({
        ...o,
        command: ['node', path.join(fixtures, 'playwright', 'mock-playwright.mjs')],
      });
    } finally {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };
  return adapter;
}

function seedWhiteBaseline(): void {
  const rel = '.qaira/baselines/desktop/home-default.png';
  const abs = path.join(cwd, rel);
  mkdirSync(path.dirname(abs), { recursive: true });
  const png = new PNG({ width: 1280, height: 800 });
  png.data.fill(255);
  writeFileSync(abs, PNG.sync.write(png));
  const wf = ulid();
  storage.db
    .prepare(
      `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'snapshot', '{}', 'completed', 'LITE', 'succeeded', ?, ?)`,
    )
    .run(wf, '2026-10-15T00:00:00Z', '2026-10-15T00:00:01Z');
  storage.db
    .prepare(
      `INSERT INTO visual_baselines (id, snapshot_id, name, route, state, viewport, image_path,
         approved_at, approved_by, workflow_id)
       VALUES (?, 'V1', 'home-default', '/', 'default', 'desktop', ?, ?, NULL, ?)`,
    )
    .run(ulid(), rel, '2026-10-15T00:00:00Z', wf);
}

function seedFailedTest(): void {
  const wf = ulid();
  const run = ulid();
  storage.db
    .prepare(
      `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'run', '{}', 'completed', 'LITE', 'failed', ?, ?)`,
    )
    .run(wf, '2026-10-15T00:00:00Z', '2026-10-15T00:00:01Z');
  storage.db
    .prepare(
      `INSERT INTO runs (id, workflow_id, test_pattern, status, passed_count, failed_count,
         flaky_count, skipped_count, duration_ms, artifacts_path, started_at, finished_at)
       VALUES (?, ?, NULL, 'failed', 0, 1, 0, 0, 10, '/tmp/x', ?, ?)`,
    )
    .run(run, wf, '2026-10-15T00:00:00Z', '2026-10-15T00:00:01Z');
  storage.db
    .prepare(
      `INSERT INTO test_results (id, run_id, test_name, test_file, status, duration_ms, error_message)
       VALUES (?, ?, 'auth > logs in', 'auth.spec.ts', 'failed', 10, 'locator not found')`,
    )
    .run(ulid(), run);
}

function seedPendingGate(): string {
  const wf = ulid();
  storage.db
    .prepare(
      `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'test', '{}', 'design_gate', 'FULL', 'blocked', ?, ?)`,
    )
    .run(wf, '2026-10-15T00:00:00Z', '2026-10-15T00:00:00Z');
  const id = ulid();
  new GatesRepository(storage.db).create({
    id,
    workflowId: wf,
    skillId: 'design.web',
    gateType: 'design_review',
    riskLevel: 'HIGH',
    confidence: 0.6,
    requiredAction: 'review',
    status: 'pending',
    payload: {},
    resolvedBy: null,
    resolutionReason: null,
    createdAt: '2026-10-15T00:00:00Z',
    resolvedAt: null,
  });
  return id;
}

const VIOLATION: AxeFinding = {
  kind: 'violation',
  id: 'image-alt',
  impact: 'critical',
  description: 'Images need alt',
  help: 'alt',
  helpUrl: 'https://y',
  tags: ['wcag2a'],
  nodes: [{ html: '<img>', target: ['img'], failureSummary: 'no alt' }],
};

type Row = {
  command: string;
  expectedExit: ExitCode;
  /** true: one "AI step skipped" warning; false: a missing-key error before any work. */
  degrades: boolean;
  exec: () => Promise<{ exitCode: ExitCode; error?: { code: string; message: string } }>;
  /** Extra assertions on what the command did (or did not do). */
  check?: () => void;
};

const rows: Row[] = [
  {
    command: 'test',
    expectedExit: ExitCode.LLM_ERROR,
    degrades: false,
    exec: () => runTest({ cwd, description: 'user can log in', storage }),
    check: () => expect(workflowCount()).toBe(0),
  },
  {
    command: 'fix --last-failure',
    expectedExit: ExitCode.LLM_ERROR,
    degrades: false,
    exec: async () => {
      seedFailedTest();
      const adapter = mockPlaywrightAdapter('report-mixed.json', 1);
      const spy = vi.spyOn(adapter, 'run');
      const r = await runFix({ cwd, lastFailure: true, storage, executionAdapter: adapter });
      expect(spy).not.toHaveBeenCalled();
      return r;
    },
    // Only the seeded run's workflow exists: fix created none.
    check: () => expect(workflowCount()).toBe(1),
  },
  {
    command: 'explore',
    expectedExit: ExitCode.LLM_ERROR,
    degrades: false,
    exec: async () => {
      const capture = vi.fn();
      const r = await runExplore({
        cwd,
        url: 'https://example.com',
        storage,
        capturePageSnapshot: capture,
      });
      expect(capture).not.toHaveBeenCalled();
      return r;
    },
    check: () => expect(workflowCount()).toBe(0),
  },
  {
    command: 'review (pending gate)',
    expectedExit: ExitCode.LLM_ERROR,
    degrades: false,
    exec: async () => {
      const gateId = seedPendingGate();
      const r = await runReview({ cwd, storage, autoApprove: true });
      expect(new GatesRepository(storage.db).listPending().map((g) => g.id)).toEqual([gateId]);
      return r;
    },
  },
  {
    command: 'run',
    expectedExit: ExitCode.TESTS_FAILED,
    degrades: true,
    exec: () =>
      runRun({ cwd, storage, executionAdapter: mockPlaywrightAdapter('report-mixed.json', 1) }),
    check: () => {
      const classified = storage.db
        .prepare('SELECT COUNT(*) AS n FROM test_results WHERE classification_json IS NOT NULL')
        .get() as { n: number };
      expect(classified.n).toBe(0);
    },
  },
  {
    command: 'snapshot check',
    expectedExit: ExitCode.TESTS_FAILED,
    degrades: true,
    exec: async () => {
      seedWhiteBaseline();
      process.env['QAIRA_STUB_REAL_BAND'] = '1';
      process.env['QAIRA_STUB_REAL_COLOR'] = 'ffffffff';
      const r = await runSnapshotCheck({
        cwd,
        storage,
        command: ['node', path.join(fixtures, 'visual', 'stub-real-screenshot.mjs')],
      });
      expect(r.check?.summary.regressions).toBe(1);
      expect(r.check?.summary.pendingReview).toBe(0);
      return r;
    },
  },
  {
    command: 'a11y',
    expectedExit: ExitCode.TESTS_FAILED,
    degrades: true,
    exec: async () => {
      const r = await runA11y({
        cwd,
        url: 'https://example.com',
        storage,
        runAxe: async () => [VIOLATION],
      });
      expect(r.violationCount).toBe(1);
      return r;
    },
  },
];

describe('commands without an API key', () => {
  it.each(rows)('$command exits $expectedExit', async (row) => {
    const result = await row.exec();
    expect(result.exitCode).toBe(row.expectedExit);
    expect(result.exitCode).not.toBe(ExitCode.INTERNAL);
    if (row.degrades) {
      expect(stderr.split(WARNING).length - 1, stderr).toBe(1);
      // No key error: the command did its deterministic work (a failed test
      // is now reported as qaira.run.tests_failed, live test).
      expect(result.error?.code ?? '').not.toMatch(/api_key/);
    } else {
      expect(stderr).not.toContain(WARNING);
      expect(result.error?.code).toBe('qaira.llm.api_key_missing');
      expect(result.error?.message).toMatch(/ANTHROPIC_API_KEY/);
    }
    row.check?.();
  });

  it('review can still reject a gate without a key', async () => {
    const gateId = seedPendingGate();
    const result = await runReview({ cwd, storage, decideForTests: () => 'reject' });
    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    expect(new GatesRepository(storage.db).findById(gateId)?.status).toBe('rejected');
  });

  it('review with nothing pending needs no key', async () => {
    const result = await runReview({ cwd, storage });
    expect(result.exitCode).toBe(ExitCode.SUCCESS);
  });
});

describe('key detection', () => {
  it('honours llm.apiKeyEnv, as the client and qaira doctor do', () => {
    expect(llmKeyCheck(undefined, { provider: 'anthropic' }).ok).toBe(false);
    process.env['QAIRA_TEST_KEY_VAR'] = 'sk-test';
    try {
      expect(llmKeyCheck(undefined, { apiKeyEnv: 'QAIRA_TEST_KEY_VAR' }).ok).toBe(true);
    } finally {
      delete process.env['QAIRA_TEST_KEY_VAR'];
    }
    const missing = llmKeyCheck(undefined, { provider: 'openai' });
    expect(missing).toMatchObject({ ok: false, envVar: 'OPENAI_API_KEY' });
  });

  it('recognises missing and rejected keys, and nothing else', () => {
    expect(isLlmKeyError({ code: 'qaira.llm.api_key_missing', message: 'x' })).toBe(true);
    expect(isLlmKeyError('ANTHROPIC_API_KEY is not set.')).toBe(true);
    expect(
      isLlmKeyError(
        new Error(
          '401 {"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
        ),
      ),
    ).toBe(true);
    expect(isLlmKeyError(new Error('401 Incorrect API key provided: sk-abc.'))).toBe(true);
    expect(isLlmKeyError(new Error('github: 401 Unauthorized'))).toBe(false);
    expect(isLlmKeyError(new Error('SQLITE_BUSY'))).toBe(false);
  });

  it('run exits 4, not 5, when a rejected key fails the workflow', () => {
    expect(
      exitCodeForOutcome('failed', 'failed', '401 {"error":{"type":"authentication_error"}}'),
    ).toBe(ExitCode.LLM_ERROR);
    expect(exitCodeForOutcome('failed', 'failed', 'something else broke')).toBe(ExitCode.INTERNAL);
  });
});
