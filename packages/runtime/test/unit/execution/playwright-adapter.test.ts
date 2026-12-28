import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import {
  exactFileFilter,
  PlaywrightAdapterError,
  PlaywrightSubprocessAdapter,
} from '../../../src/execution/playwright-adapter.js';
import { Storage } from '../../../src/storage/db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturesRoot = path.resolve(__dirname, '../../fixtures/playwright');
const mockScript = path.join(fixturesRoot, 'mock-playwright.mjs');

let tmpDir: string;
let storage: Storage;
let auditLogger: AuditLogger;
let workflowId: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-pw-'));
  storage = Storage.open(':memory:');
  auditLogger = new AuditLogger(storage.db);
  workflowId = ulid();
  storage.db
    .prepare(
      `INSERT INTO workflows
        (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'test', '{}', 'created', 'LITE', 'running', ?, ?)`,
    )
    .run(workflowId, '2026-05-04T00:00:00Z', '2026-05-04T00:00:00Z');
});

afterEach(() => {
  storage.close();
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function makeAdapter(): PlaywrightSubprocessAdapter {
  return new PlaywrightSubprocessAdapter({ storage, auditLogger });
}

function envFor(reportFixture: string, exitCode = 0, mode: 'file' | 'stdout' | 'none' = 'file') {
  return {
    QAIRA_MOCK_PLAYWRIGHT_REPORT: path.join(fixturesRoot, reportFixture),
    QAIRA_MOCK_PLAYWRIGHT_EXIT: String(exitCode),
    QAIRA_MOCK_PLAYWRIGHT_OUTPUT_MODE: mode,
  };
}

/**
 * Wrap a base process.env with the mock fixtures. We can't pass envs
 * directly to the adapter (it uses its own env merge), so tests stash
 * them on process.env before invoking and restore after.
 */
async function withMockEnv<T>(envs: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const original: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(envs)) {
    original[k] = process.env[k];
    process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(original)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// ── Happy path ───────────────────────────────────────────────────────

describe('PlaywrightSubprocessAdapter — all-passed fixture', () => {
  it('persists a runs row with status=passed and the right counts', async () => {
    const adapter = makeAdapter();
    const result = await withMockEnv(envFor('report-all-passed.json', 0), () =>
      adapter.run({
        cwd: tmpDir,
        workflowId,
        command: ['node', mockScript],
        artifactsDir: path.join(tmpDir, 'runs'),
      }),
    );
    expect(result.runRow.status).toBe('passed');
    expect(result.runRow.passedCount).toBe(2);
    expect(result.runRow.failedCount).toBe(0);
    expect(result.runRow.flakyCount).toBe(0);
    expect(result.runRow.skippedCount).toBe(0);
    expect(result.runRow.workflowId).toBe(workflowId);
    expect(result.runRow.finishedAt).not.toBeNull();
  });

  it('writes one test_results row per parsed test', async () => {
    const adapter = makeAdapter();
    const result = await withMockEnv(envFor('report-all-passed.json'), () =>
      adapter.run({
        cwd: tmpDir,
        workflowId,
        command: ['node', mockScript],
        artifactsDir: path.join(tmpDir, 'runs'),
      }),
    );
    expect(result.testResults).toHaveLength(2);
    for (const tr of result.testResults) {
      expect(tr.runId).toBe(result.runRow.id);
      expect(tr.status).toBe('passed');
      expect(tr.errorMessage).toBeNull();
    }
  });

  it('emits an execution.completed audit event with the run summary', async () => {
    const adapter = makeAdapter();
    const result = await withMockEnv(envFor('report-all-passed.json'), () =>
      adapter.run({
        cwd: tmpDir,
        workflowId,
        command: ['node', mockScript],
        artifactsDir: path.join(tmpDir, 'runs'),
      }),
    );
    const rows = storage.db
      .prepare(
        "SELECT event, payload_json FROM audit_log WHERE workflow_id = ? AND event = 'execution.completed'",
      )
      .all(workflowId) as Array<{ event: string; payload_json: string }>;
    expect(rows).toHaveLength(1);
    const payload = JSON.parse(rows[0]!.payload_json) as Record<string, unknown>;
    expect(payload['runId']).toBe(result.runRow.id);
    expect(payload['status']).toBe('passed');
    expect(payload['passedCount']).toBe(2);
    expect(payload['exitCode']).toBe(0);
  });

  it('writes results.json under the artifactsDir', async () => {
    const adapter = makeAdapter();
    const result = await withMockEnv(envFor('report-all-passed.json'), () =>
      adapter.run({
        cwd: tmpDir,
        workflowId,
        command: ['node', mockScript],
        artifactsDir: path.join(tmpDir, 'runs'),
      }),
    );
    const reportPath = path.join(result.artifactsPath, 'results.json');
    expect(existsSync(reportPath)).toBe(true);
    const parsed = JSON.parse(readFileSync(reportPath, 'utf-8')) as Record<string, unknown>;
    expect(parsed['stats']).toBeDefined();
  });
});

// ── Mixed (failed + flaky + skipped) ────────────────────────────────

describe('PlaywrightSubprocessAdapter — mixed fixture', () => {
  it('rolls up status to "failed" when any test failed', async () => {
    const adapter = makeAdapter();
    const result = await withMockEnv(envFor('report-mixed.json', 1), () =>
      adapter.run({
        cwd: tmpDir,
        workflowId,
        command: ['node', mockScript],
        artifactsDir: path.join(tmpDir, 'runs'),
      }),
    );
    expect(result.runRow.status).toBe('failed');
    expect(result.runRow.passedCount).toBe(1);
    expect(result.runRow.failedCount).toBe(1);
    expect(result.runRow.flakyCount).toBe(1);
    expect(result.runRow.skippedCount).toBe(1);
  });

  it('preserves error_message on the failed test_results row', async () => {
    const adapter = makeAdapter();
    const result = await withMockEnv(envFor('report-mixed.json', 1), () =>
      adapter.run({
        cwd: tmpDir,
        workflowId,
        command: ['node', mockScript],
        artifactsDir: path.join(tmpDir, 'runs'),
      }),
    );
    const failed = result.testResults.find((t) => t.status === 'failed');
    expect(failed?.errorMessage).toMatch(/Expected URL to match/);
  });
});

// ── Subprocess fallback paths ───────────────────────────────────────

describe('PlaywrightSubprocessAdapter — stdout fallback', () => {
  it('parses report from stdout when env-var file is absent', async () => {
    const adapter = makeAdapter();
    const result = await withMockEnv(envFor('report-all-passed.json', 0, 'stdout'), () =>
      adapter.run({
        cwd: tmpDir,
        workflowId,
        command: ['node', mockScript],
        artifactsDir: path.join(tmpDir, 'runs'),
      }),
    );
    expect(result.runRow.status).toBe('passed');
    expect(result.runRow.passedCount).toBe(2);
  });
});

describe('PlaywrightSubprocessAdapter — errored path', () => {
  it('marks status=errored when no report is produced and exit code is nonzero', async () => {
    const adapter = makeAdapter();
    const result = await withMockEnv(envFor('report-all-passed.json', 1, 'none'), () =>
      adapter.run({
        cwd: tmpDir,
        workflowId,
        command: ['node', mockScript],
        artifactsDir: path.join(tmpDir, 'runs'),
      }),
    );
    expect(result.runRow.status).toBe('errored');
    expect(result.testResults).toHaveLength(0);
  });

  it('audit event payload includes parseFailedReason when no report', async () => {
    const adapter = makeAdapter();
    const result = await withMockEnv(envFor('report-all-passed.json', 1, 'none'), () =>
      adapter.run({
        cwd: tmpDir,
        workflowId,
        command: ['node', mockScript],
        artifactsDir: path.join(tmpDir, 'runs'),
      }),
    );
    const row = storage.db
      .prepare(
        "SELECT payload_json FROM audit_log WHERE workflow_id = ? AND event = 'execution.completed'",
      )
      .get(workflowId) as { payload_json: string };
    const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    expect(payload['parseFailedReason']).toMatch(/report file not produced/);
    void result;
  });
});

// Qaira-002: a runner-level failure is never a green run.
describe('PlaywrightSubprocessAdapter — runner errors after passing tests', () => {
  const run = (fixture: string, exitCode: number) =>
    withMockEnv(envFor(fixture, exitCode), () =>
      makeAdapter().run({
        cwd: tmpDir,
        workflowId,
        command: ['node', mockScript],
        artifactsDir: path.join(tmpDir, 'runs'),
      }),
    );

  const errorReason = (): unknown => {
    const row = storage.db
      .prepare(
        "SELECT payload_json FROM audit_log WHERE workflow_id = ? AND event = 'execution.completed'",
      )
      .get(workflowId) as { payload_json: string };
    return (JSON.parse(row.payload_json) as Record<string, unknown>)['errorReason'];
  };

  it('marks a run errored when global teardown throws after every test passed', async () => {
    const result = await run('report-teardown-error.json', 1);
    expect(result.runRow.status).toBe('errored');
    expect(result.runRow.passedCount).toBe(1);
    expect(errorReason()).toContain('EVALUATION_GLOBAL_TEARDOWN_FAILURE');
  });

  it('marks a run errored when Playwright exits non-zero although no test failed', async () => {
    const result = await run('report-all-passed.json', 1);
    expect(result.runRow.status).toBe('errored');
    expect(errorReason()).toMatch(/exited 1 although no test failed/);
  });

  it('keeps a real test failure as failed, whatever the exit code', async () => {
    const result = await run('report-mixed.json', 1);
    expect(result.runRow.status).toBe('failed');
  });

  it('does not call a run errored when blocked tests explain the non-zero exit', async () => {
    const result = await run('report-blocked.json', 1);
    expect(result.runRow.status).toBe('mixed');
    expect(result.runRow.failedCount).toBe(0);
  });

  it('keeps a clean run passed', async () => {
    const result = await run('report-all-passed.json', 0);
    expect(result.runRow.status).toBe('passed');
  });
});

// ── Spawn errors / args / cancellation ──────────────────────────────

describe('PlaywrightSubprocessAdapter — error surfaces', () => {
  it('surfaces a missing binary clearly: throws PlaywrightAdapterError(spawn_failed)', async () => {
    // Post-B1: resolveSpawn() asks Windows `where` for the binary.
    // When the binary is unknown on PATH (any platform), the spawn
    // raises ENOENT and the adapter rejects with
    // PlaywrightAdapterError(spawn_failed). Pre-B1 used shell:true on
    // Windows which produced an "errored" run row instead — uniform
    // throw is a strict improvement.
    const adapter = makeAdapter();
    await expect(
      adapter.run({
        cwd: tmpDir,
        workflowId,
        command: ['definitely-not-a-real-binary-zzz'],
        artifactsDir: path.join(tmpDir, 'runs'),
      }),
    ).rejects.toBeInstanceOf(PlaywrightAdapterError);
  });

  it('throws PlaywrightAdapterError(invalid_command) on empty command array', async () => {
    const adapter = makeAdapter();
    await expect(
      adapter.run({
        cwd: tmpDir,
        workflowId,
        command: [],
        artifactsDir: path.join(tmpDir, 'runs'),
      }),
    ).rejects.toMatchObject({ code: 'qaira.execution.invalid_command' });
  });
});

describe('PlaywrightSubprocessAdapter — pattern + extra args', () => {
  it('still produces a report when a pattern is passed', async () => {
    const adapter = makeAdapter();
    const result = await withMockEnv(envFor('report-all-passed.json'), () =>
      adapter.run({
        cwd: tmpDir,
        workflowId,
        command: ['node', mockScript],
        pattern: 'tests/auth/**',
        extraArgs: ['--workers=1'],
        artifactsDir: path.join(tmpDir, 'runs'),
      }),
    );
    expect(result.runRow.testPattern).toBe('tests/auth/**');
    expect(result.runRow.status).toBe('passed');
  });
});

describe('PlaywrightSubprocessAdapter — DB integrity', () => {
  it('always inserts a runs row, even on subprocess failure', async () => {
    const adapter = makeAdapter();
    const result = await withMockEnv(envFor('report-mixed.json', 1, 'none'), () =>
      adapter.run({
        cwd: tmpDir,
        workflowId,
        command: ['node', mockScript],
        artifactsDir: path.join(tmpDir, 'runs'),
      }),
    );
    const row = storage.db
      .prepare('SELECT * FROM runs WHERE id = ?')
      .get(result.runRow.id) as Record<string, unknown>;
    expect(row).toBeDefined();
    expect(row['status']).toBe('errored');
    expect(row['workflow_id']).toBe(workflowId);
    expect(row['finished_at']).not.toBeNull();
  });
});

// ── Explicit file selection (defect 11) ─────────────────────────────

describe('PlaywrightSubprocessAdapter — explicit files', () => {
  const filteringScript = path.join(fixturesRoot, 'mock-playwright-filtering.mjs');

  function writeSpec(root: string, rel: string): void {
    const abs = path.join(root, rel);
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, `// ${rel}\n`);
  }

  async function runWithFiles(root: string, files: string[]) {
    return withMockEnv({ QAIRA_MOCK_FAILING_FILES: 'auth.spec.ts' }, () =>
      makeAdapter().run({
        cwd: root,
        workflowId,
        command: ['node', filteringScript],
        files,
        artifactsDir: path.join(tmpDir, 'runs'),
      }),
    );
  }

  it('runs exactly the listed files, not near-name or nested look-alikes', async () => {
    for (const rel of [
      'tests/auth.spec.ts',
      'tests/user-login/user-login.spec.ts',
      'tests/user-login/old-user-login.spec.ts',
      'tests/user-login/user-login.spec.tsx',
      'tests/nested/tests/user-login/user-login.spec.ts',
    ]) {
      writeSpec(tmpDir, rel);
    }
    const result = await runWithFiles(tmpDir, ['tests/user-login/user-login.spec.ts']);
    expect(result.testResults.map((r) => r.testFile)).toEqual(['user-login/user-login.spec.ts']);
    expect(result.runRow.passedCount).toBe(1);
    expect(result.runRow.failedCount).toBe(0);
  });

  it('selects files under a project path containing spaces and shell metacharacters', async () => {
    const root = path.join(tmpDir, 'my proj & co^1 (x) 100%');
    writeSpec(root, 'tests/auth.spec.ts');
    writeSpec(root, 'tests/gen/a.spec.ts');
    const result = await runWithFiles(root, ['tests/gen/a.spec.ts']);
    expect(result.testResults.map((r) => r.testFile)).toEqual(['gen/a.spec.ts']);
  });

  it('builds filters from cmd.exe-safe characters only', () => {
    const filter = exactFileFilter(path.join(tmpDir, 'a b&c^d|e%f', 'tests', 'x.spec.ts'));
    // Only letters, digits, `_ . - [ ] \ / $` — nothing cmd.exe interprets.
    expect(filter).toMatch(/^[\w.\-[\]\\/$]+$/);
    expect(filter).not.toMatch(/[\^|&%<>\s"]/);
    expect(filter.endsWith('x.spec.ts$')).toBe(true);
  });

  it('rejects a pattern and explicit files together', async () => {
    await expect(
      makeAdapter().run({
        cwd: tmpDir,
        workflowId,
        command: ['node', filteringScript],
        pattern: 'tests',
        files: ['tests/a.spec.ts'],
      }),
    ).rejects.toThrow(/pattern.*files|files.*pattern/i);
  });
});

// Defect 6: no terminal colour codes in stored results, and the captured
// Playwright child runs with FORCE_COLOR=0 (and without NO_COLOR, which makes
// Playwright's workers warn that it is ignored).
describe('PlaywrightSubprocessAdapter — colour', () => {
  it('stores coloured errors without escapes and runs the child with FORCE_COLOR=0', async () => {
    const result = await withMockEnv({ NO_COLOR: '1', FORCE_COLOR: '3' }, () =>
      makeAdapter().run({
        cwd: tmpDir,
        workflowId,
        command: ['node', path.join(fixturesRoot, 'mock-playwright-colour-env.mjs')],
      }),
    );
    const row = storage.db
      .prepare('SELECT error_message, error_stack FROM test_results WHERE run_id = ?')
      .get(result.runRow.id) as { error_message: string; error_stack: string };
    expect(row.error_message).not.toContain('\u001b');
    expect(row.error_stack).not.toContain('\u001b');
    expect(row.error_message).toBe('Error: expect(locator) failed FORCE_COLOR=0 NO_COLOR=unset');
    expect(result.testResults[0]!.errorMessage).toBe(row.error_message);
  });
});

// OpenAI live run: the failure page was computed but never returned, so the
// classifier and healer still did not see it.
describe('PlaywrightSubprocessAdapter — page at failure', () => {
  it("returns each failed test's error-context page snapshot", async () => {
    const contextFile = path.join(tmpDir, 'error-context.md');
    writeFileSync(contextFile, '# Error details\n\n```yaml\n- paragraph: Hello, demo\n```\n');
    const reportFile = path.join(tmpDir, 'report-with-context.json');
    writeFileSync(
      reportFile,
      JSON.stringify({
        suites: [
          {
            title: 'auth.spec.ts',
            file: 'auth.spec.ts',
            specs: [
              {
                title: 'dashboard shows greeting',
                file: 'auth.spec.ts',
                tests: [
                  {
                    results: [
                      {
                        status: 'failed',
                        duration: 10,
                        error: { message: 'expect(locator).toHaveText(expected) failed' },
                        attachments: [
                          {
                            name: 'error-context',
                            contentType: 'text/markdown',
                            path: contextFile,
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    );
    const result = await withMockEnv(
      {
        QAIRA_MOCK_PLAYWRIGHT_REPORT: reportFile,
        QAIRA_MOCK_PLAYWRIGHT_EXIT: '1',
        QAIRA_MOCK_PLAYWRIGHT_OUTPUT_MODE: 'file',
      },
      () =>
        makeAdapter().run({
          cwd: tmpDir,
          workflowId,
          command: ['node', mockScript],
          artifactsDir: path.join(tmpDir, 'runs'),
        }),
    );
    const failed = result.testResults.find((t) => t.status === 'failed')!;
    expect(result.failurePages).toEqual({ [failed.id]: '- paragraph: Hello, demo' });
  });
});
