import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as yamlParse, stringify as yamlStringify } from 'yaml';
import { AuditLogger, LlmClient, PlaywrightSubprocessAdapter, Storage } from '@qaira/runtime';
import { installPlaywrightTypeFixture, MockLlmClient } from '@qaira/runtime/test-helpers';
import { runInit } from '../../../src/commands/init.js';
import { runRun } from '../../../src/commands/run.js';
import { ExitCode } from '../../../src/exit-codes.js';
import { formatCommandError } from '../../../src/protocol.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Reuse the runtime package's mock-playwright fixture so we don't need
// a real Playwright install in CLI tests.
const mockScript = path.resolve(
  __dirname,
  '../../../../runtime/test/fixtures/playwright/mock-playwright.mjs',
);
const fixturesRoot = path.dirname(mockScript);

let tmpDir: string;
let storage: Storage;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-run-cmd-'));
  runInit({ cwd: tmpDir, nonInteractive: true, force: true });
  storage = Storage.open(path.join(tmpDir, '.qaira', 'workflows.db'), {
    skipMigrations: true,
  });
});

afterEach(() => {
  storage.close();
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/**
 * Build an adapter pinned to `node mock-playwright.mjs` so tests run
 * with no real Playwright install. The fixture script copies a chosen
 * report JSON to PLAYWRIGHT_JSON_OUTPUT_NAME.
 */
function makeAdapterFor(
  reportFixture: string,
  exitCode: number = 0,
): { adapter: PlaywrightSubprocessAdapter; restore: () => void } {
  const audit = new AuditLogger(storage.db);
  const adapter = new PlaywrightSubprocessAdapter({ storage, auditLogger: audit });
  // Patch the adapter's run method to inject our env and command.
  const original = adapter.run.bind(adapter);
  const reports = path.join(fixturesRoot, reportFixture);
  adapter.run = async (opts) =>
    withMockEnv(
      {
        QAIRA_MOCK_PLAYWRIGHT_REPORT: reports,
        QAIRA_MOCK_PLAYWRIGHT_EXIT: String(exitCode),
        QAIRA_MOCK_PLAYWRIGHT_OUTPUT_MODE: 'file',
      },
      () => original({ ...opts, command: ['node', mockScript] }),
    );
  return {
    adapter,
    restore: () => {
      adapter.run = original;
    },
  };
}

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

function seedClassifyResponse(llm: MockLlmClient): void {
  llm.enqueue({
    toolCalls: [
      {
        id: 't_classify',
        name: 'submit',
        input: {
          classification: {
            category: 'real_failure',
            confidence: 0.88,
            reasoning: 'oracle violated',
            suggestedAction: 'create_defect',
            signals: ['assertion failure', 'reproducible across runs'],
          },
          selfReportedConfidence: 0.88,
        },
      },
    ],
  });
}

// ── Argument validation ─────────────────────────────────────────────

describe('runRun — argument validation', () => {
  it('rejects an uninitialised project (.qaira/ missing) with USER_ERROR', async () => {
    const otherDir = mkdtempSync(path.join(tmpdir(), 'qaira-run-uninit-'));
    try {
      const result = await runRun({
        cwd: otherDir,
        llm: new MockLlmClient(),
      });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.run.not_initialized');
    } finally {
      rmSync(otherDir, { recursive: true, force: true });
    }
  });
});

// ── Happy path: all-passed (no LLM calls) ──────────────────────────

describe('runRun — all-passed (no LLM calls)', () => {
  it('exits SUCCESS, no classify.result invocation', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const llm = new MockLlmClient();
      const { adapter, restore } = makeAdapterFor('report-all-passed.json', 0);
      try {
        const result = await runRun({
          cwd: tmpDir,
          llm,
          storage,
          executionAdapter: adapter,
        });
        expect(result.exitCode).toBe(ExitCode.SUCCESS);
        expect(result.workflowId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
        expect(result.runId).toBeDefined();
        // No LLM call happened — green run path.
        expect(llm.callCount()).toBe(0);
      } finally {
        restore();
      }
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('writes runs + test_results rows to the DB', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const { adapter, restore } = makeAdapterFor('report-all-passed.json', 0);
      try {
        const result = await runRun({
          cwd: tmpDir,
          llm: new MockLlmClient(),
          storage,
          executionAdapter: adapter,
        });
        expect(result.exitCode).toBe(ExitCode.SUCCESS);
        const runs = storage.db
          .prepare('SELECT * FROM runs WHERE workflow_id = ?')
          .all(result.workflowId) as Array<Record<string, unknown>>;
        expect(runs.length).toBe(1);
        expect(runs[0]?.['status']).toBe('passed');

        const trs = storage.db
          .prepare('SELECT * FROM test_results WHERE run_id = ?')
          .all(runs[0]?.['id']) as Array<Record<string, unknown>>;
        expect(trs.length).toBe(2);
        for (const tr of trs) {
          expect(tr['status']).toBe('passed');
          expect(tr['classification_json']).toBeNull();
        }
      } finally {
        restore();
      }
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

describe('runRun — standalone generated-test preflight', () => {
  it('validates discovered Qaira files and audits evidence before execution', async () => {
    installPlaywrightTypeFixture(tmpDir);
    mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
    writeFileSync(
      path.join(tmpDir, 'tests', 'generated.spec.ts'),
      [
        '// Generated by Qaira v0.6.0 (workflow: 01JTZ1MV7Q8X3R2WFP9D5K8YRH)',
        "import { test, expect } from '@playwright/test';",
        "test('valid', async ({ page }) => { await expect(page.getByRole('button')).toBeVisible(); });",
      ].join('\n'),
    );
    const { adapter, restore } = makeAdapterFor('report-all-passed.json');
    try {
      const result = await runRun({
        cwd: tmpDir,
        llm: new MockLlmClient(),
        storage,
        executionAdapter: adapter,
        quiet: true,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      const row = storage.db
        .prepare(
          "SELECT payload_json FROM audit_log WHERE workflow_id = ? AND event = 'generation.validated'",
        )
        .get(result.workflowId) as { payload_json: string };
      const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      expect(payload['discovery']).toBe('standalone');
      expect((payload['report'] as { status: string }).status).toBe('passed');
    } finally {
      restore();
    }
  });

  it('blocks invalid generated source before invoking the execution adapter', async () => {
    installPlaywrightTypeFixture(tmpDir);
    mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
    writeFileSync(
      path.join(tmpDir, 'tests', 'generated.spec.ts'),
      [
        '// Generated by Qaira v0.6.0 (workflow: 01JTZ1MV7Q8X3R2WFP9D5K8YRH)',
        "import { test, expect } from '@playwright/test';",
        "test('invalid', async () => { expect(1).toBe(2) }",
      ].join('\n'),
    );
    const { adapter, restore } = makeAdapterFor('report-all-passed.json');
    const runSpy = vi.spyOn(adapter, 'run');
    try {
      const result = await runRun({
        cwd: tmpDir,
        llm: new MockLlmClient(),
        storage,
        executionAdapter: adapter,
        quiet: true,
      });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.generation.validation_failed');
      expect(runSpy).not.toHaveBeenCalled();
      const events = storage.db
        .prepare('SELECT event FROM audit_log WHERE workflow_id = ? ORDER BY id')
        .all(result.workflowId) as Array<{ event: string }>;
      expect(events.map((event) => event.event)).toContain('generation.failed');
      expect(events.map((event) => event.event)).not.toContain('execution.completed');
    } finally {
      runSpy.mockRestore();
      restore();
    }
  });

  it('revalidates generated files when a running standalone workflow resumes', async () => {
    installPlaywrightTypeFixture(tmpDir);
    mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
    writeFileSync(
      path.join(tmpDir, 'tests', 'generated.spec.ts'),
      [
        '// Generated by Qaira v0.6.0 (workflow: 01JTZ1MV7Q8X3R2WFP9D5K8YRH)',
        "import { test, expect } from '@playwright/test';",
        "test('invalid', async () => { expect(missingName).toBe(1); });",
      ].join('\n'),
    );
    const workflowId = '01JTZ1MV7Q8X3R2WFP9D5K8YRJ';
    const now = '2026-09-03T00:00:00.000Z';
    storage.db
      .prepare(
        `INSERT INTO workflows
          (id, command, args_json, state, mode, status, created_at, updated_at)
         VALUES (?, 'run', ?, 'running', 'LITE', 'running', ?, ?)`,
      )
      .run(workflowId, JSON.stringify({ cwd: tmpDir, testDir: 'tests' }), now, now);
    const { adapter, restore } = makeAdapterFor('report-all-passed.json');
    const runSpy = vi.spyOn(adapter, 'run');
    try {
      const result = await runRun({
        cwd: tmpDir,
        workflowId,
        llm: new MockLlmClient(),
        storage,
        executionAdapter: adapter,
        quiet: true,
      });
      expect(result.workflowId).toBe(workflowId);
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.generation.validation_failed');
      expect(runSpy).not.toHaveBeenCalled();
    } finally {
      runSpy.mockRestore();
      restore();
    }
  });
});

// ── Mixed results: classify.result invoked per failed test ──────────

describe('runRun — mixed results (classify each failure)', () => {
  it('exits USER_ERROR (1) when any test failed', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const llm = new MockLlmClient();
      seedClassifyResponse(llm); // mixed fixture has 1 failed test → 1 classify call
      const { adapter, restore } = makeAdapterFor('report-mixed.json', 1);
      try {
        const result = await runRun({
          cwd: tmpDir,
          llm,
          storage,
          executionAdapter: adapter,
        });
        expect(result.exitCode).toBe(ExitCode.TESTS_FAILED);
      } finally {
        restore();
      }
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('persists the classification on the failed test_results row', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const llm = new MockLlmClient();
      seedClassifyResponse(llm);
      const { adapter, restore } = makeAdapterFor('report-mixed.json', 1);
      try {
        const result = await runRun({
          cwd: tmpDir,
          llm,
          storage,
          executionAdapter: adapter,
        });
        expect(result.runId).toBeDefined();

        const failedRow = storage.db
          .prepare(
            "SELECT classification_json FROM test_results WHERE run_id = ? AND status = 'failed'",
          )
          .get(result.runId) as { classification_json: string | null };
        expect(failedRow.classification_json).not.toBeNull();
        const parsed = JSON.parse(failedRow.classification_json!) as Record<string, unknown>;
        const c = parsed['classification'] as Record<string, unknown>;
        expect(c['category']).toBe('real_failure');
        expect(c['suggestedAction']).toBe('create_defect');

        // Passed/flaky/skipped rows stay unclassified.
        const others = storage.db
          .prepare(
            "SELECT status, classification_json FROM test_results WHERE run_id = ? AND status != 'failed'",
          )
          .all(result.runId) as Array<{ status: string; classification_json: string | null }>;
        for (const r of others) {
          expect(r.classification_json, `${r.status} row`).toBeNull();
        }
      } finally {
        restore();
      }
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('emits the canonical orchestrator + audit event sequence', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const llm = new MockLlmClient();
      seedClassifyResponse(llm);
      const { adapter, restore } = makeAdapterFor('report-mixed.json', 1);
      try {
        const result = await runRun({
          cwd: tmpDir,
          llm,
          storage,
          executionAdapter: adapter,
        });
        // Orchestrator-level events: started → exec → finished.
        // (Per-iteration classify.result calls are recorded in the
        // audit log but not surfaced as orchestrator skill_completed
        // events — those are reserved for handler-level outputs.)
        const kinds = (result.events ?? []).map((e) => e.kind);
        expect(kinds[0]).toBe('workflow_started');
        expect(kinds.at(-1)).toBe('workflow_finished');
        const handlerSkills = (result.events ?? [])
          .filter((e) => e.kind === 'skill_completed')
          .map((e) => (e.kind === 'skill_completed' ? e.skillId : ''));
        expect(handlerSkills).toContain('execute.playwright');

        // Audit log: classify.result skill was actually invoked
        // (skill.invoked + skill.completed rows present).
        const auditSkills = (
          storage.db
            .prepare(
              `SELECT skill_id FROM audit_log
               WHERE workflow_id = ? AND skill_id IS NOT NULL
               GROUP BY skill_id ORDER BY skill_id`,
            )
            .all(result.workflowId) as Array<{ skill_id: string }>
        ).map((r) => r.skill_id);
        expect(auditSkills).toContain('execute.playwright');
        expect(auditSkills).toContain('classify.result');
      } finally {
        restore();
      }
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// ── --no-classify path ─────────────────────────────────────────────

describe('runRun — --no-classify', () => {
  it('skips LLM classification even when tests failed', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const llm = new MockLlmClient();
      // Don't enqueue any classify response — if classify ran it'd throw.
      const { adapter, restore } = makeAdapterFor('report-mixed.json', 1);
      try {
        const result = await runRun({
          cwd: tmpDir,
          llm,
          storage,
          executionAdapter: adapter,
          noClassify: true,
        });
        expect(result.exitCode).toBe(ExitCode.TESTS_FAILED); // still 1 — failures present
        expect(llm.callCount()).toBe(0);

        // No classification persisted on the failed row either.
        const failedRow = storage.db
          .prepare(
            "SELECT classification_json FROM test_results WHERE run_id = ? AND status = 'failed'",
          )
          .get(result.runId) as { classification_json: string | null };
        expect(failedRow.classification_json).toBeNull();
      } finally {
        restore();
      }
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// ── Errored path (Playwright failed to start) ──────────────────────

describe('runRun — errored (Playwright failed to start)', () => {
  it('exits TOOL_ERROR (3) when the run row status is errored', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const audit = new AuditLogger(storage.db);
      const adapter = new PlaywrightSubprocessAdapter({ storage, auditLogger: audit });
      // Patch to spawn the mock with output-mode=none + exit=1 so the
      // adapter sees no report + nonzero exit → status=errored.
      const original = adapter.run.bind(adapter);
      adapter.run = async (opts) =>
        withMockEnv(
          {
            QAIRA_MOCK_PLAYWRIGHT_REPORT: path.join(fixturesRoot, 'report-all-passed.json'),
            QAIRA_MOCK_PLAYWRIGHT_EXIT: '1',
            QAIRA_MOCK_PLAYWRIGHT_OUTPUT_MODE: 'none',
          },
          () => original({ ...opts, command: ['node', mockScript] }),
        );

      const result = await runRun({
        cwd: tmpDir,
        llm: new MockLlmClient(),
        storage,
        executionAdapter: adapter,
      });
      expect(result.exitCode).toBe(ExitCode.TOOL_ERROR);
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// ── --json mode ────────────────────────────────────────────────────

describe('runRun — --json', () => {
  it('emits NDJSON, one event per line', async () => {
    const lines: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      lines.push(typeof chunk === 'string' ? chunk : chunk.toString('utf-8'));
      return true;
    });
    try {
      const llm = new MockLlmClient();
      seedClassifyResponse(llm);
      const { adapter, restore } = makeAdapterFor('report-mixed.json', 1);
      try {
        const result = await runRun({
          cwd: tmpDir,
          llm,
          storage,
          executionAdapter: adapter,
          json: true,
        });
        expect(result.exitCode).toBe(ExitCode.TESTS_FAILED);
        const ndjson = lines.filter((l) => l.trim().length > 0);
        for (const line of ndjson) {
          const trimmed = line.trim();
          expect(() => JSON.parse(trimmed) as unknown).not.toThrow();
          const parsed = JSON.parse(trimmed) as Record<string, unknown>;
          expect(typeof parsed['kind']).toBe('string');
        }
        const kinds = ndjson.map((l) => (JSON.parse(l.trim()) as { kind: string }).kind);
        expect(kinds[0]).toBe('workflow_started');
        expect(kinds.at(-1)).toBe('workflow_finished');
      } finally {
        restore();
      }
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  // Defect 6: Playwright colours its error text; --json and storage get it plain.
  it('emits and stores a coloured Playwright error without escape sequences', async () => {
    const lines: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      lines.push(typeof chunk === 'string' ? chunk : chunk.toString('utf-8'));
      return true;
    });
    try {
      const { adapter, restore } = makeAdapterFor('report-coloured-error.json', 1);
      try {
        const result = await runRun({
          cwd: tmpDir,
          llm: new MockLlmClient(),
          storage,
          executionAdapter: adapter,
          json: true,
          noClassify: true,
        });
        const out = lines.join('');
        expect(out).toContain('"errorMessage"');
        expect(out).toContain('expect(locator).toHaveText(expected) failed');
        expect(out).not.toContain('\\u001b');
        expect(out).not.toContain('\u001b');
        const row = storage.db
          .prepare('SELECT error_message, error_stack FROM test_results WHERE run_id = ?')
          .get(result.runId) as { error_message: string; error_stack: string };
        expect(row.error_message).toMatch(/^Error: expect\(locator\)\.toHaveText/);
        expect(row.error_message).not.toContain('\u001b');
        expect(row.error_stack).not.toContain('\u001b');
      } finally {
        restore();
      }
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// ── --quiet mode ───────────────────────────────────────────────────

describe('runRun — --quiet', () => {
  it('writes nothing to stdout', async () => {
    const writes: string[] = [];
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      writes.push(typeof chunk === 'string' ? chunk : chunk.toString('utf-8'));
      return true;
    });
    try {
      const { adapter, restore } = makeAdapterFor('report-all-passed.json', 0);
      try {
        const result = await runRun({
          cwd: tmpDir,
          llm: new MockLlmClient(),
          storage,
          executionAdapter: adapter,
          quiet: true,
        });
        expect(result.exitCode).toBe(ExitCode.SUCCESS);
        expect(writes.join('')).toBe('');
      } finally {
        restore();
      }
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// ── Healing wiring: classify(heal_locator) → healing → applied ──────

describe('runRun — heal wiring (W5-T1 via the run command)', () => {
  function seedHealResponses(llm: MockLlmClient): void {
    // classify.result → heal_locator (the mixed fixture's 1 failed test)
    llm.enqueue({
      toolCalls: [
        {
          id: 't_classify',
          name: 'submit',
          input: {
            classification: {
              category: 'locator_broken',
              confidence: 0.9,
              reasoning: 'selector no longer matches',
              suggestedAction: 'heal_locator',
              signals: ['element not found'],
            },
            selfReportedConfidence: 0.9,
          },
        },
      ],
    });
    // heal.locator → a confident auto_apply fix
    llm.enqueue({
      toolCalls: [
        {
          id: 't_heal',
          name: 'submit',
          input: {
            fix: {
              oldLocator: "page.getByTestId('login-submit')",
              newLocator: "page.getByRole('button', { name: /sign in/i })",
              fixKind: 'selector_updated',
              confidence: 0.95,
              reasoning: 'role selector is stabler',
              candidatesConsidered: [],
            },
            patchPreview: '',
            applyRecommendation: 'auto_apply',
            selfReportedConfidence: 0.95,
          },
        },
      ],
    });
  }

  it('routes a heal_locator failure through healing and patches the spec (TRUST)', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      installPlaywrightTypeFixture(tmpDir);
      // The mixed fixture's failed test lives in tests/auth/login.spec.ts.
      // Create it with the old locator + set app.baseUrl so the healing
      // state captures a page.
      const specPath = path.join(tmpDir, 'tests', 'auth', 'login.spec.ts');
      mkdirSync(path.dirname(specPath), { recursive: true });
      writeFileSync(
        specPath,
        [
          "import { test, expect } from '@playwright/test';",
          "test('S2: Invalid password rejected', async ({ page }) => {",
          "  await page.getByTestId('login-submit').click();",
          '});',
          '',
        ].join('\n'),
        'utf-8',
      );
      appendFileSync(
        path.join(tmpDir, '.qaira', 'config.yaml'),
        '\napp:\n  baseUrl: http://localhost/login\n',
      );

      const llm = new MockLlmClient();
      seedHealResponses(llm);
      const { adapter, restore } = makeAdapterFor('report-mixed.json', 1);
      try {
        const result = await runRun({
          cwd: tmpDir,
          mode: 'TRUST',
          // noHealVerify: this test asserts the apply in isolation; the
          // re-verify loop is covered in heal-fsm.integration.test.ts.
          noHealVerify: true,
          llm,
          storage,
          executionAdapter: adapter,
          // Inject a page snapshot containing the new locator's token so
          // applyLocatorFix's snapshot check passes (no real Playwright).
          capturePageSnapshot: async () => ({
            url: 'http://localhost/login',
            html: '<button>Sign in</button>',
          }),
        });
        // Run still reports failure (the heal doesn't re-run the test),
        // but the spec file should now be patched.
        expect(result.exitCode).toBe(ExitCode.TESTS_FAILED);
        const patched = readFileSync(specPath, 'utf-8');
        expect(patched).not.toContain("getByTestId('login-submit')");
        expect(patched).toContain("getByRole('button'");
      } finally {
        restore();
      }
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('--no-heal skips the healing state (spec left untouched)', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const specPath = path.join(tmpDir, 'tests', 'auth', 'login.spec.ts');
      mkdirSync(path.dirname(specPath), { recursive: true });
      const original = [
        "import { test, expect } from '@playwright/test';",
        "test('S2: Invalid password rejected', async ({ page }) => {",
        "  await page.getByTestId('login-submit').click();",
        '});',
        '',
      ].join('\n');
      writeFileSync(specPath, original, 'utf-8');
      appendFileSync(
        path.join(tmpDir, '.qaira', 'config.yaml'),
        '\napp:\n  baseUrl: http://localhost/login\n',
      );

      const llm = new MockLlmClient();
      // Only the classify call happens; no heal.locator call with --no-heal.
      llm.enqueue({
        toolCalls: [
          {
            id: 't_classify',
            name: 'submit',
            input: {
              classification: {
                category: 'locator_broken',
                confidence: 0.9,
                reasoning: 'r',
                suggestedAction: 'heal_locator',
                signals: ['s'],
              },
              selfReportedConfidence: 0.9,
            },
          },
        ],
      });
      const { adapter, restore } = makeAdapterFor('report-mixed.json', 1);
      try {
        const result = await runRun({
          cwd: tmpDir,
          mode: 'TRUST',
          noHeal: true,
          llm,
          storage,
          executionAdapter: adapter,
        });
        expect(result.exitCode).toBe(ExitCode.TESTS_FAILED);
        // No heal happened → file unchanged, only 1 LLM call (classify).
        expect(readFileSync(specPath, 'utf-8')).toBe(original);
        expect(llm.callCount()).toBe(1);
      } finally {
        restore();
      }
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it.each([
    // User-controlled config: TRUST applies. (Regression: `qaira run` ignored the configured
    // mode and always defaulted to LITE. Found via the live heal-cycle run.)
    { source: 'QAIRA_CONFIG_OVERRIDES', inRepo: false, applied: true },
    // Project config cannot turn TRUST on: a cloned repository would otherwise make Qaira apply
    // changes without asking. The heal is proposed, not applied.
    { source: '.qaira/config.yaml', inRepo: true, applied: false },
  ])('TRUST from $source auto-applies the heal: $applied', async ({ inRepo, applied }) => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      installPlaywrightTypeFixture(tmpDir);
      const specPath = path.join(tmpDir, 'tests', 'auth', 'login.spec.ts');
      mkdirSync(path.dirname(specPath), { recursive: true });
      writeFileSync(
        specPath,
        [
          "import { test, expect } from '@playwright/test';",
          "test('S2: Invalid password rejected', async ({ page }) => {",
          "  await page.getByTestId('login-submit').click();",
          '});',
          '',
        ].join('\n'),
        'utf-8',
      );
      // mode: TRUST in config; NO explicit `mode` opt passed to runRun. In the repository case,
      // replace the init default `mode: LITE` in place rather than appending a duplicate key.
      const cfgPath = path.join(tmpDir, '.qaira', 'config.yaml');
      const initial = readFileSync(cfgPath, 'utf-8');
      const cfg = inRepo ? initial.replace(/^mode:.*$/m, 'mode: TRUST') : initial;
      writeFileSync(cfgPath, `${cfg}\napp:\n  baseUrl: http://localhost/login\n`, 'utf-8');
      const env = inRepo ? {} : { QAIRA_CONFIG_OVERRIDES: JSON.stringify({ mode: 'TRUST' }) };

      const llm = new MockLlmClient();
      seedHealResponses(llm);
      const { adapter, restore } = makeAdapterFor('report-mixed.json', 1);
      try {
        const result = await runRun({
          cwd: tmpDir,
          // no mode here — must come from config
          configSelection: { env },
          noHealVerify: true,
          llm,
          storage,
          executionAdapter: adapter,
          capturePageSnapshot: async () => ({
            url: 'http://localhost/login',
            html: '<button>Sign in</button>',
          }),
        });
        expect(result.exitCode).toBe(ExitCode.TESTS_FAILED);
        const patched = readFileSync(specPath, 'utf-8');
        if (applied) {
          expect(patched).not.toContain("getByTestId('login-submit')");
          expect(patched).toContain("getByRole('button'");
        } else {
          expect(patched).toContain("getByTestId('login-submit')");
          expect(stderrSpy.mock.calls.join('')).toContain('mode: TRUST in .qaira/config.yaml');
        }
      } finally {
        restore();
      }
    } finally {
      stdoutSpy.mockRestore();
      stderrSpy.mockRestore();
    }
  });
});

// ── --workflow resume ───────────────────────────────────────────────

describe('runRun — --workflow resume', () => {
  it('resumes a completed run-only workflow by id (no-op, same id)', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const { adapter, restore } = makeAdapterFor('report-all-passed.json', 0);
      try {
        const first = await runRun({
          cwd: tmpDir,
          llm: new MockLlmClient(),
          storage,
          executionAdapter: adapter,
        });
        expect(first.exitCode).toBe(ExitCode.SUCCESS);

        const before = (
          storage.db.prepare('SELECT COUNT(*) AS n FROM workflows').get() as { n: number }
        ).n;

        // Resume the (terminal) workflow — replays the recorded outcome,
        // no new workflow row.
        const resumed = await runRun({
          cwd: tmpDir,
          workflowId: first.workflowId,
          llm: new MockLlmClient(),
          storage,
          executionAdapter: adapter,
        });
        expect(resumed.workflowId).toBe(first.workflowId);

        const after = (
          storage.db.prepare('SELECT COUNT(*) AS n FROM workflows').get() as { n: number }
        ).n;
        expect(after).toBe(before);
      } finally {
        restore();
      }
    } finally {
      stdoutSpy.mockRestore();
    }
  });

  it('returns a clean USER_ERROR when resuming an unknown workflow id', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runRun({
        cwd: tmpDir,
        workflowId: '01ZZZZZZZZZZZZZZZZZZZZZZZZ',
        llm: new MockLlmClient(),
        storage,
      });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.run.workflow_not_found');
    } finally {
      stdoutSpy.mockRestore();
    }
  });
});

// ── AI results summary (defect 14) ────────────────────────────────

describe('runRun — prints classifications, heal proposals, and filed defects', () => {
  const GREETING = 'auth.spec.ts > dashboard shows greeting';
  const LOGIN = 'auth.spec.ts > login button submits credentials';
  const DEFECT_TITLE = '[HIGH] Dashboard greeting shows the username instead of the display name';

  function submit(id: string, input: unknown): { toolCalls: Array<Record<string, unknown>> } {
    return { toolCalls: [{ id, name: 'submit', input }] };
  }

  /** classify (greeting) → classify (login) → heal.locator → defect.create, in FSM order. */
  function seed(llm: MockLlmClient, withDefect = true): void {
    llm.enqueue(
      submit('t_c1', {
        classification: {
          category: 'real_failure',
          confidence: 0.82,
          reasoning:
            'The greeting text "Hello, demo" does not match the expected "Hello, Demo User". The locator resolved fine.',
          suggestedAction: 'create_defect',
          signals: ['assertion mismatch'],
        },
        selfReportedConfidence: 0.82,
      }) as never,
      submit('t_c2', {
        classification: {
          category: 'locator_broken',
          confidence: 0.72,
          reasoning:
            "Locator '#login-button' resolved to 0 elements. The button was re-identified.",
          suggestedAction: 'heal_locator',
          signals: ['element not found'],
        },
        selfReportedConfidence: 0.72,
      }) as never,
      submit('t_heal', {
        fix: {
          oldLocator: "page.locator('#login-button')",
          newLocator: "page.getByTestId('login-btn')",
          fixKind: 'selector_updated',
          confidence: 0.9,
          reasoning: 'the button is id="submit" data-testid="login-btn"',
          candidatesConsidered: [],
        },
        patchPreview: '',
        applyRecommendation: 'auto_apply',
        selfReportedConfidence: 0.9,
      }) as never,
    );
    if (withDefect) {
      llm.enqueue(
        submit('t_defect', {
          defect: {
            title: DEFECT_TITLE,
            body: '## Summary\nGreeting shows "Hello, demo".',
            labels: ['qaira'],
            severity: 'high',
          },
          filed: { target: 'stdout', success: true },
          selfReportedConfidence: 0.8,
        }) as never,
      );
    }
  }

  function setUpProject(): void {
    installPlaywrightTypeFixture(tmpDir);
    const specPath = path.join(tmpDir, 'tests', 'auth.spec.ts');
    mkdirSync(path.dirname(specPath), { recursive: true });
    writeFileSync(
      specPath,
      [
        "import { test, expect } from '@playwright/test';",
        "test('login button submits credentials', async ({ page }) => {",
        "  await page.locator('#login-button').click();",
        '});',
        '',
      ].join('\n'),
      'utf-8',
    );
    appendFileSync(
      path.join(tmpDir, '.qaira', 'config.yaml'),
      '\napp:\n  baseUrl: http://localhost/login\n',
    );
  }

  const capture = async (): Promise<{ url: string; html: string }> => ({
    url: 'http://localhost/login',
    html: '<button id="submit" data-testid="login-btn">Log in</button>',
  });

  function invocations(workflowId: string, skillId: string): number {
    const row = storage.db
      .prepare(
        `SELECT COUNT(*) AS n FROM audit_log WHERE workflow_id = ? AND skill_id = ? AND event = 'skill.invoked'`,
      )
      .get(workflowId, skillId) as { n: number };
    return row.n;
  }

  it('renders the human-readable summary (snapshot) and files the create_defect failure once', async () => {
    setUpProject();
    const chunks: string[] = [];
    const out = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
      chunks.push(typeof c === 'string' ? c : c.toString('utf-8'));
      return true;
    });
    const llm = new MockLlmClient();
    seed(llm);
    const { adapter, restore } = makeAdapterFor('report-run-summary.json', 1);
    try {
      const result = await runRun({
        cwd: tmpDir,
        storage,
        llm,
        mode: 'LITE',
        executionAdapter: adapter,
        capturePageSnapshot: capture,
      });
      const text = chunks.join('');
      const start = text.indexOf('Classification\n');
      const end = text.indexOf('\nDone.');
      expect(start).toBeGreaterThanOrEqual(0);
      expect(text.slice(start, end)).toBe(
        [
          'Classification',
          `  ✗ ${GREETING}`,
          '      real failure (0.82) — The greeting text "Hello, demo" does not match the expected "Hello, Demo User".',
          `  ✗ ${LOGIN}`,
          "      broken locator (0.72) — Locator '#login-button' resolved to 0 elements.",
          '',
          'Proposed heal (not applied — LITE mode)',
          `  ${LOGIN}`,
          "  - page.locator('#login-button')",
          "  + page.getByTestId('login-btn')",
          '  Apply with: qaira fix tests/auth.spec.ts --scenario "login button submits credentials" --auto',
          '',
          'Defects',
          `  ✓ filed (stdout): ${DEFECT_TITLE}`,
          '',
        ].join('\n'),
      );

      // Per-test results carry their classification in --json (OpenAI live
      // run: the only per-test rows were the pre-classification ones).
      expect(result.testResults?.find((t) => t.testName === GREETING)).toMatchObject({
        status: 'failed',
        classification: { category: 'real_failure' },
      });

      // Exactly one defect.create, for the real failure only.
      expect(invocations(result.workflowId!, 'defect.create')).toBe(1);
      expect(llm.queueLength()).toBe(0);

      // The same data in the machine-readable result (--json).
      expect(result.summary).toEqual({
        classifications: [
          expect.objectContaining({
            testName: GREETING,
            category: 'real_failure',
            confidence: 0.82,
            suggestedAction: 'create_defect',
          }),
          expect.objectContaining({
            testName: LOGIN,
            category: 'locator_broken',
            confidence: 0.72,
            suggestedAction: 'heal_locator',
          }),
        ],
        heal: expect.objectContaining({
          status: 'proposed',
          testName: LOGIN,
          oldLocator: "page.locator('#login-button')",
          newLocator: "page.getByTestId('login-btn')",
          mode: 'LITE',
        }),
        defects: [
          expect.objectContaining({ title: DEFECT_TITLE, target: 'stdout', success: true }),
        ],
      });
      // The spec was not modified in LITE mode.
      expect(readFileSync(path.join(tmpDir, 'tests', 'auth.spec.ts'), 'utf-8')).toContain(
        "page.locator('#login-button')",
      );
    } finally {
      restore();
      out.mockRestore();
    }
  });

  it('--no-defect files nothing and says so', async () => {
    setUpProject();
    const chunks: string[] = [];
    const out = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
      chunks.push(typeof c === 'string' ? c : c.toString('utf-8'));
      return true;
    });
    const llm = new MockLlmClient();
    seed(llm, false);
    const { adapter, restore } = makeAdapterFor('report-run-summary.json', 1);
    try {
      const result = await runRun({
        cwd: tmpDir,
        storage,
        llm,
        mode: 'LITE',
        noDefect: true,
        executionAdapter: adapter,
        capturePageSnapshot: capture,
      });
      expect(invocations(result.workflowId!, 'defect.create')).toBe(0);
      expect(result.summary?.defects).toEqual([]);
      expect(chunks.join('')).toContain('Defects\n  not filed (--no-defect)');
    } finally {
      restore();
      out.mockRestore();
    }
  });
});

// Defect 9a: a failed workflow's message is printed once (the final error
// line), not also in the "Workflow failed" progress line.
describe('runRun — failure message printed once', () => {
  it('prints a rejected-key failure once and keeps the code out of human output', async () => {
    const reject401 = async (): Promise<Response> =>
      new Response(
        JSON.stringify({
          type: 'error',
          error: { type: 'authentication_error', message: 'invalid x-api-key' },
        }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      );
    const out: string[] = [];
    const capture = (chunk: unknown): boolean => {
      out.push(typeof chunk === 'string' ? chunk : String(chunk));
      return true;
    };
    const so = vi.spyOn(process.stdout, 'write').mockImplementation(capture);
    const se = vi.spyOn(process.stderr, 'write').mockImplementation(capture);
    const { adapter, restore } = makeAdapterFor('report-mixed.json', 1);
    try {
      const result = await runRun({
        cwd: tmpDir,
        llm: new LlmClient({ apiKey: 'sk-ant-revoked', fetch: reject401, maxRetries: 0 }),
        storage,
        executionAdapter: adapter,
      });
      out.push(formatCommandError(result.error!, false));
      const text = out.join('');
      const message = 'API key rejected by Anthropic (401). Check or rotate ANTHROPIC_API_KEY.';
      expect(result.exitCode).toBe(ExitCode.LLM_ERROR);
      expect(text.split(message).length - 1).toBe(1);
      expect(text).toContain('Workflow failed');
      expect(text).not.toContain('qaira.llm.api_key_rejected');
    } finally {
      restore();
      so.mockRestore();
      se.mockRestore();
    }
  });
});

describe('runRun — arguments after -- (live test H7)', () => {
  it('passes them to Playwright unchanged', async () => {
    const { adapter, restore } = makeAdapterFor('report-all-passed.json');
    const runSpy = vi.spyOn(adapter, 'run');
    try {
      await runRun({
        cwd: tmpDir,
        llm: new MockLlmClient(),
        storage,
        executionAdapter: adapter,
        quiet: true,
        noClassify: true,
        playwrightArgs: ['-g', 'login'],
      });
      expect(runSpy).toHaveBeenCalled();
      expect(runSpy.mock.calls[0]![0].extraArgs).toEqual(['-g', 'login']);
    } finally {
      runSpy.mockRestore();
      restore();
    }
  });
});

describe('runRun — Playwright ran nothing (live test: silent errored run)', () => {
  it('says why', async () => {
    const { adapter, restore } = makeAdapterFor('report-no-tests.json', 1);
    let out = '';
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
      out += String(c);
      return true;
    });
    try {
      const result = await runRun({
        cwd: tmpDir,
        llm: new MockLlmClient(),
        storage,
        executionAdapter: adapter,
        noClassify: true,
      });
      expect(result.exitCode).toBe(ExitCode.TOOL_ERROR);
      expect(result.error).toMatchObject({
        code: 'qaira.run.playwright_errored',
        message: expect.stringContaining(
          'Playwright did not run the tests: Error: No tests found.',
        ),
      });
      void out;
    } finally {
      spy.mockRestore();
      restore();
    }
  });
});

// `defects.target` was ignored by `qaira run` (always stdout). It is honoured
// now, and an external tracker only gets a failure that fails again (v0.6).
describe('runRun — defects.target and reproduction', () => {
  it('re-runs a failure before filing to GitHub, and does not file one that passes', async () => {
    const configPath = path.join(tmpDir, '.qaira', 'config.yaml');
    const config = yamlParse(readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
    config['defects'] = { target: 'github', repo: 'acme/app' };
    writeFileSync(configPath, yamlStringify(config));
    const first = makeAdapterFor('report-heal-target-failed.json', 1);
    const second = makeAdapterFor('report-heal-target-passed.json', 0);
    let call = 0;
    const adapter = {
      run: async (opts: Parameters<PlaywrightSubprocessAdapter['run']>[0]) => {
        call += 1;
        return call === 1 ? first.adapter.run(opts) : second.adapter.run(opts);
      },
    } as unknown as PlaywrightSubprocessAdapter;
    let mcpCalls = 0;
    const mcpClient = {
      callTool: async () => {
        mcpCalls += 1;
        return { content: [{ type: 'text', text: 'https://github.com/acme/app/issues/1' }] };
      },
      close: async () => undefined,
    } as never;
    const llm = new MockLlmClient();
    seedClassifyResponse(llm);
    const quiet = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runRun({
        cwd: tmpDir,
        storage,
        llm,
        noHeal: true,
        executionAdapter: adapter,
        mcpClient,
      });
      expect(call).toBe(2);
      expect(mcpCalls).toBe(0);
      expect(result.summary?.defects).toEqual([
        expect.objectContaining({
          target: 'github',
          success: false,
          error: expect.stringContaining('passed when re-run'),
        }),
      ]);
    } finally {
      quiet.mockRestore();
      first.restore();
      second.restore();
    }
  });
});
