/**
 * Integration (defect 1): run results are covered by `history --verify`.
 *
 * A real `qaira run` (mock Playwright) records results; editing a result in
 * the database afterwards must make `history --verify` fail and name the test,
 * and `history` must mark the affected run.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditLogger, PlaywrightSubprocessAdapter, Storage } from '@qaira/runtime';
import { MockLlmClient } from '@qaira/runtime/test-helpers';
import { runHistory } from '../../src/commands/history.js';
import { runInit } from '../../src/commands/init.js';
import { runRun } from '../../src/commands/run.js';
import { ExitCode } from '../../src/exit-codes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturesRoot = path.resolve(__dirname, '../../../runtime/test/fixtures/playwright');
const mockScript = path.join(fixturesRoot, 'mock-playwright.mjs');

let tmpDir: string;
let storage: Storage;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-results-integrity-'));
  runInit({ cwd: tmpDir, nonInteractive: true, force: true });
  storage = Storage.open(path.join(tmpDir, '.qaira', 'workflows.db'), { skipMigrations: true });
});

afterEach(() => {
  storage.close();
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function capture(): { chunks: string[]; restore: () => void } {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
    chunks.push(typeof c === 'string' ? c : c.toString('utf-8'));
    return true;
  });
  return { chunks, restore: () => spy.mockRestore() };
}

async function recordRun(): Promise<string> {
  const adapter = new PlaywrightSubprocessAdapter({
    storage,
    auditLogger: new AuditLogger(storage.db),
  });
  const original = adapter.run.bind(adapter);
  adapter.run = async (opts) => {
    const env = {
      QAIRA_MOCK_PLAYWRIGHT_REPORT: path.join(fixturesRoot, 'report-run-summary.json'),
      QAIRA_MOCK_PLAYWRIGHT_EXIT: '1',
      QAIRA_MOCK_PLAYWRIGHT_OUTPUT_MODE: 'file',
    };
    const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
    Object.assign(process.env, env);
    try {
      return await original({ ...opts, command: ['node', mockScript] });
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };
  const { restore } = capture();
  try {
    const result = await runRun({
      cwd: tmpDir,
      storage,
      llm: new MockLlmClient(),
      noClassify: true,
      noHeal: true,
      noDefect: true,
      executionAdapter: adapter,
    });
    expect(result.exitCode).toBe(ExitCode.TESTS_FAILED); // 2 failures in the fixture
    return result.workflowId!;
  } finally {
    restore();
  }
}

describe('history --verify covers run results', () => {
  it('verifies an untouched run, then fails and names the test after a result is flipped', async () => {
    const workflowId = await recordRun();

    let out = capture();
    try {
      const clean = await runHistory({ cwd: tmpDir, storage, verify: true });
      expect(clean.exitCode).toBe(ExitCode.SUCCESS);
      expect(out.chunks.join('')).toContain('Results verified');
    } finally {
      out.restore();
    }

    storage.db
      .prepare(
        `UPDATE test_results SET status = 'passed', error_message = NULL WHERE test_name = ?`,
      )
      .run('auth.spec.ts > dashboard shows greeting');

    out = capture();
    try {
      const tampered = await runHistory({ cwd: tmpDir, storage, verify: true });
      expect(tampered.exitCode).toBe(ExitCode.USER_ERROR);
      expect(tampered.verify?.results?.valid).toBe(false);
      const text = out.chunks.join('');
      expect(text).toContain('auth.spec.ts > dashboard shows greeting');
      expect(text).toMatch(/changed after it was recorded/);
    } finally {
      out.restore();
    }

    out = capture();
    try {
      await runHistory({ cwd: tmpDir, storage });
      const table = out.chunks.join('');
      const row = table.split('\n').find((l) => l.startsWith(workflowId))!;
      expect(row).toContain('!');
      expect(table).toMatch(/! = results changed since they were recorded/);
    } finally {
      out.restore();
    }
  });

  it('catches the tamper script pattern: results and run totals both rewritten to green', async () => {
    await recordRun();
    storage.db
      .prepare(
        `UPDATE test_results SET status = 'passed', error_message = NULL WHERE status = 'failed'`,
      )
      .run();
    storage.db
      .prepare(
        `UPDATE runs SET status = 'passed', passed_count = passed_count + failed_count, failed_count = 0`,
      )
      .run();
    const out = capture();
    try {
      const r = await runHistory({ cwd: tmpDir, storage, verify: true });
      expect(r.exitCode).toBe(ExitCode.USER_ERROR);
      const text = out.chunks.join('');
      expect(text).toContain('auth.spec.ts > dashboard shows greeting');
      expect(text).toContain('auth.spec.ts > login button submits credentials');
    } finally {
      out.restore();
    }
  });
});
