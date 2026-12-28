import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditLogger, LlmClient, PlaywrightSubprocessAdapter, Storage } from '@qaira/runtime';
import { ulid } from '@qaira/shared';
import { MockLlmClient, installPlaywrightTypeFixture } from '@qaira/runtime/test-helpers';
import { runInit } from '../../../src/commands/init.js';
import { runRun } from '../../../src/commands/run.js';
import { runTest } from '../../../src/commands/test.js';
import { ExitCode } from '../../../src/exit-codes.js';
import { formatCommandError, serializeCliOutput } from '../../../src/protocol.js';

let tmpDir: string;
let storage: Storage;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-test-cmd-'));
  installPlaywrightTypeFixture(tmpDir);
  // Initialise a real .qaira/ for each test so loadConfig + memory work.
  runInit({ cwd: tmpDir, nonInteractive: true, force: true });
  // Open one Storage handle reused by the runTest call so the test can
  // inspect the audit log afterwards.
  storage = Storage.open(path.join(tmpDir, '.qaira', 'workflows.db'), { skipMigrations: true });
});

afterEach(() => {
  storage.close();
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/**
 * Build a MockLlmClient seeded with one valid response per real skill in
 * the v0.1 chain (intake → risk → design.web → write.web). Outputs match
 * the canonical golden shapes — coverage rules pass, schemas validate.
 */
function seedHappyPath(invalidSource = false): MockLlmClient {
  const llm = new MockLlmClient();

  // 1. requirements.intake
  llm.enqueue({
    toolCalls: [
      {
        id: 't_intake',
        name: 'submit',
        input: {
          requirements: [
            {
              id: 'R1',
              description: 'User can sign up with email and password',
              type: 'functional',
              category: 'auth',
              priority: 'P0',
              acceptanceCriteria: [
                'Given a new user, When they enter email and password, Then they land on /dashboard',
              ],
              sourceText: 'user can sign up with email and password',
            },
            {
              id: 'R2',
              description: 'Password meets minimum strength',
              type: 'non_functional',
              category: 'security',
              priority: 'P1',
              acceptanceCriteria: [
                'Given the signup form, When password < 10 chars, Then validation fires',
              ],
              sourceText: 'password',
            },
          ],
          ambiguities: [],
          detectedFeatureName: 'email-password-signup',
          selfReportedConfidence: 0.85,
          reasoning: 'two requirements extracted from description',
        },
      },
    ],
  });

  // 2. risk.score
  llm.enqueue({
    toolCalls: [
      {
        id: 't_risk',
        name: 'submit',
        input: {
          perRequirement: [
            {
              requirementId: 'R1',
              level: 'LOW',
              factors: [],
              rationale:
                'happy-path fixture: keep risk LOW so the W9 gate matrix says skip in default LITE mode',
            },
            {
              requirementId: 'R2',
              level: 'LOW',
              factors: [],
              rationale: 'same — pass-through happy-path test',
            },
          ],
          overallLevel: 'LOW',
          overallRationale: 'happy-path fixture',
          selfReportedConfidence: 0.86,
        },
      },
    ],
  });

  // 3. design.web
  llm.enqueue({
    toolCalls: [
      {
        id: 't_design',
        name: 'submit',
        input: {
          designSpec: {
            featureName: 'email-password-signup',
            suiteName: 'auth/signup',
            scenarios: [
              {
                id: 'S1',
                name: 'Happy path signup',
                requirementIds: ['R1'],
                preconditions: ['on signup page'],
                steps: ['enter email', 'enter password', 'submit'],
                oracle: 'Redirected to dashboard',
                dataNeeds: ['valid email', 'valid password'],
                priority: 'P0',
                riskLevel: 'HIGH',
                testType: 'happy_path',
                automationSuitability: 0.85,
                designTechnique: 'equivalence_partitioning',
              },
              {
                id: 'S2',
                name: 'Reject already-registered email',
                requirementIds: ['R1'],
                preconditions: ['on signup page', 'email exists'],
                steps: ['enter taken email', 'enter password', 'submit'],
                oracle: 'Error message shown',
                dataNeeds: ['existing email', 'valid password'],
                priority: 'P0',
                riskLevel: 'HIGH',
                testType: 'negative',
                automationSuitability: 0.85,
                designTechnique: 'decision_table',
              },
              {
                id: 'S3',
                name: 'Password below min length rejected',
                requirementIds: ['R2'],
                preconditions: ['on signup page'],
                steps: ['enter email', 'enter short password', 'submit'],
                oracle: 'Inline validation error appears',
                dataNeeds: ['valid email', 'password too short'],
                priority: 'P1',
                riskLevel: 'MEDIUM',
                testType: 'boundary',
                automationSuitability: 0.9,
                designTechnique: 'boundary_value_analysis',
              },
            ],
            coverageNotes: {
              requirementCoverage: [
                { requirementId: 'R1', scenarioIds: ['S1', 'S2'] },
                { requirementId: 'R2', scenarioIds: ['S3'] },
              ],
              gapsIdentified: [],
              designTechniquesUsed: [
                'equivalence_partitioning',
                'decision_table',
                'boundary_value_analysis',
              ],
            },
          },
          selfReportedConfidence: 0.84,
          reasoning: 'three scenarios with happy/negative/boundary variety',
        },
      },
    ],
  });

  // 4. write.web
  const generatedContents =
    `// Generated by Qaira v0.1.x (workflow: <ulid will be filled by runtime>)\n` +
    `// Generated at: <iso-8601 will be filled by runtime>\n` +
    `// DesignSpec: .qaira/specs/<workflow-id>/DesignSpec.json\n` +
    `// Edit freely — Qaira will preserve manual changes when re-generating.\n\n` +
    `import { test, expect } from '@playwright/test';\n\n` +
    `test.describe('auth/signup', () => {\n` +
    `  test('S1: Happy path signup', async ({ page }) => {\n` +
    `    await page.goto('/signup');\n` +
    `    await expect(page).toHaveURL(/\\/dashboard/);\n` +
    `  });\n` +
    `  test('S2: Reject already-registered email', async ({ page }) => {\n` +
    `    await page.goto('/signup');\n` +
    `    await expect(page.getByText(/email/i)).toBeVisible();\n` +
    `  });\n` +
    `  test('S3: Password below min length rejected', async ({ page }) => {\n` +
    `    await page.goto('/signup');\n` +
    `    await expect(page.getByText(/length/i)).toBeVisible();\n` +
    `  });\n` +
    `});\n`;
  const write = {
    toolCalls: [
      {
        id: 't_write',
        name: 'submit',
        input: {
          files: [
            {
              path: 'tests/auth/signup/email-password-signup.spec.ts',
              kind: 'spec',
              scenarioIds: ['S1', 'S2', 'S3'],
              contents: generatedContents + (invalidSource ? '\nconst invalid: string = 42;' : ''),
            },
          ],
          importsRequired: ['@playwright/test'],
          qairaMdSuggestions: [],
          selfReportedConfidence: 0.88,
          reasoning: 'three scenarios in a single spec file',
        },
      },
    ],
  };
  llm.enqueue(write);
  // Invalid code gets one repair attempt (live test H2); it stays invalid.
  if (invalidSource) llm.enqueue(write);

  return llm;
}

describe('runTest — argument validation', () => {
  it('rejects an empty description with USER_ERROR + no_description code', async () => {
    const result = await runTest({
      cwd: tmpDir,
      description: '   ',
      llm: new MockLlmClient(),
      storage,
    });
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(result.error?.code).toBe('qaira.test.no_description');
  });

  it('rejects an uninitialised project (.qaira/ missing) with USER_ERROR', async () => {
    const otherDir = mkdtempSync(path.join(tmpdir(), 'qaira-uninit-'));
    try {
      const result = await runTest({
        cwd: otherDir,
        description: 'whatever',
        llm: new MockLlmClient(),
      });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.test.not_initialized');
    } finally {
      rmSync(otherDir, { recursive: true, force: true });
    }
  });
});

describe('runTest — happy-path E2E', () => {
  it('runs intake → risk → design → write and exits SUCCESS', async () => {
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runTest({
        cwd: tmpDir,
        description: 'user can sign up with email and password',
        llm: seedHappyPath(),
        storage,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.workflowId).toBeDefined();
      expect(result.workflowId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('persists DesignSpec.json under .qaira/specs/<workflow-id>/', async () => {
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runTest({
        cwd: tmpDir,
        description: 'user can sign up',
        llm: seedHappyPath(),
        storage,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      const designPath = path.join(
        tmpDir,
        '.qaira',
        'specs',
        result.workflowId!,
        'DesignSpec.json',
      );
      expect(existsSync(designPath)).toBe(true);
      const parsed = JSON.parse(readFileSync(designPath, 'utf-8')) as Record<string, unknown>;
      expect(parsed['featureName']).toBe('email-password-signup');
      expect(parsed['suiteName']).toBe('auth/signup');
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('writes the generated spec under tests/ with header injected at runtime', async () => {
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runTest({
        cwd: tmpDir,
        description: 'user can sign up',
        llm: seedHappyPath(),
        storage,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      const specPath = path.join(
        tmpDir,
        'tests',
        'auth',
        'signup',
        'email-password-signup.spec.ts',
      );
      expect(existsSync(specPath)).toBe(true);
      const contents = readFileSync(specPath, 'utf-8');
      // Header placeholders replaced with the real workflow id + ISO time.
      expect(contents).toContain(`workflow: ${result.workflowId}`);
      expect(contents).not.toContain('<ulid will be filled by runtime>');
      expect(contents).not.toContain('<iso-8601 will be filled by runtime>');
      // Generated test bodies preserved.
      expect(contents).toContain("test('S1: Happy path signup'");
      expect(contents).toContain("test('S2: Reject already-registered email'");
      expect(contents).toContain("test('S3: Password below min length rejected'");
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('reports both DesignSpec and generated spec in result.filesWritten', async () => {
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runTest({
        cwd: tmpDir,
        description: 'user can sign up',
        llm: seedHappyPath(),
        storage,
      });
      expect(result.filesWritten?.length).toBe(2);
      expect(result.filesWritten?.some((p) => p.endsWith('DesignSpec.json'))).toBe(true);
      expect(result.filesWritten?.some((p) => p.endsWith('email-password-signup.spec.ts'))).toBe(
        true,
      );
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('surfaces uninstalled importsRequired deps + qairaMdSuggestions to stdout (F9)', async () => {
    // Seed a package.json so the F9 dep-missing filter has something to
    // compare against. No @playwright/test in deps → footer must fire.
    writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'fixture', version: '1.0.0' }, null, 2),
      'utf-8',
    );
    const chunks: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
      chunks.push(typeof c === 'string' ? c : c.toString('utf-8'));
      return true;
    });
    try {
      const result = await runTest({
        cwd: tmpDir,
        description: 'user can sign up',
        llm: seedHappyPath(),
        storage,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      const out = chunks.join('');
      // seedHappyPath declares importsRequired: ['@playwright/test'].
      // package.json has no deps → footer fires with install hint.
      expect(out).toMatch(/Missing dependencies/);
      expect(out).toMatch(/@playwright\/test/);
      expect(out).toMatch(/install --save-dev|add -D/);
      // qairaMdSuggestions is empty in the fixture → no Review notes block.
      expect(out).not.toMatch(/Review notes/);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('renders qairaMdSuggestions under a "Review notes" header when populated (F9)', async () => {
    writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'fixture', version: '1.0.0' }, null, 2),
      'utf-8',
    );
    // Reuse the canonical happy-path queue (intake → risk → design.web)
    // and replace ONLY the write.web tool response with one that has
    // populated qairaMdSuggestions. Writes also @playwright/test as
    // an importsRequired so the missing-deps footer co-fires.
    const happy = seedHappyPath();
    // Drain the four queued responses into a buffer, replace the last,
    // and re-enqueue. MockLlmClient.queueLength reports the count
    // after enqueue; 4 responses are queued at this point.
    happy.reset();
    // Re-seed via a fresh seedHappyPath call captured locally.
    const fresh = seedHappyPath();
    fresh.reset(); // discard fresh's queue
    // Now hand-build the four. The first three mirror seedHappyPath's
    // intake/risk/design payloads (taken from a successful run);
    // the fourth (write.web) is our custom one with qairaMdSuggestions.
    const intakeRisk = seedHappyPath();
    void intakeRisk; // we just want its queue contents copied
    // Easier: just reuse seedHappyPath's first three responses by
    // not resetting and instead building a fresh client inline.
    const llm = new MockLlmClient();
    const happyFull = seedHappyPath();
    // happyFull has all four queued in order. We can't peek into the
    // queue, so the simplest path is to instead enqueue ALL four onto
    // `llm` directly via the same payloads. Read the test fixture
    // inline rather than refactoring seedHappyPath, since this is one
    // test and the fixtures are checked-in goldens elsewhere too.
    void happyFull;
    // intake
    llm.enqueue({
      toolCalls: [
        {
          id: 't_intake',
          name: 'submit',
          input: {
            requirements: [
              {
                id: 'R1',
                description: 'User can sign up with email and password',
                type: 'functional',
                category: 'auth',
                priority: 'P0',
                acceptanceCriteria: ['Given a new user, …, Then …'],
                sourceText: 'sign up',
              },
            ],
            ambiguities: [],
            detectedFeatureName: 'email-password-signup',
            selfReportedConfidence: 0.85,
            reasoning: 'extracted',
          },
        },
      ],
    });
    // risk
    llm.enqueue({
      toolCalls: [
        {
          id: 't_risk',
          name: 'submit',
          input: {
            perRequirement: [
              { requirementId: 'R1', level: 'LOW', factors: [], rationale: 'happy-path test' },
            ],
            overallLevel: 'LOW',
            overallRationale: 'happy-path test',
            selfReportedConfidence: 0.86,
          },
        },
      ],
    });
    // design.web
    llm.enqueue({
      toolCalls: [
        {
          id: 't_design',
          name: 'submit',
          input: {
            designSpec: {
              featureName: 'email-password-signup',
              suiteName: 'auth/signup',
              scenarios: [
                {
                  id: 'S1',
                  name: 'Happy path',
                  requirementIds: ['R1'],
                  preconditions: [],
                  steps: ['enter email', 'submit'],
                  oracle: 'redirected to /dashboard',
                  dataNeeds: [],
                  priority: 'P0',
                  riskLevel: 'HIGH',
                  testType: 'happy_path',
                  automationSuitability: 0.9,
                  designTechnique: 'equivalence_partitioning',
                },
              ],
              coverageNotes: {
                requirementCoverage: [{ requirementId: 'R1', scenarioIds: ['S1'] }],
                gapsIdentified: [],
                designTechniquesUsed: ['equivalence_partitioning'],
              },
            },
            selfReportedConfidence: 0.85,
            reasoning: 'one scenario',
          },
        },
      ],
    });
    // write.web — the one we care about
    llm.enqueue({
      toolCalls: [
        {
          id: 't_write',
          name: 'submit',
          input: {
            files: [
              {
                path: 'tests/auth/signup/email-password-signup.spec.ts',
                kind: 'spec',
                scenarioIds: ['S1'],
                contents:
                  '// Generated by Qaira v0.1.x (workflow: <ulid will be filled by runtime>)\n' +
                  '// Generated at: <iso-8601 will be filled by runtime>\n' +
                  '// DesignSpec: .qaira/specs/<workflow-id>/DesignSpec.json\n' +
                  '// Edit freely — Qaira will preserve manual changes when re-generating.\n\n' +
                  "import { test, expect } from '@playwright/test';\n" +
                  "test('S1', async ({ page }) => { await page.goto('/'); await expect(page).toHaveURL('/'); });\n",
              },
            ],
            importsRequired: ['@playwright/test'],
            qairaMdSuggestions: [
              'Add a happy-path screenshot baseline once the signup flow is stable.',
              'TC-S1 assumes /dashboard is the success URL — confirm with the team.',
            ],
            selfReportedConfidence: 0.85,
            reasoning: 'one spec',
          },
        },
      ],
    });

    const chunks: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
      chunks.push(typeof c === 'string' ? c : c.toString('utf-8'));
      return true;
    });
    try {
      const result = await runTest({
        cwd: tmpDir,
        description: 'user can sign up',
        llm,
        storage,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      const out = chunks.join('');
      expect(out).toMatch(/Review notes \(2\)/);
      expect(out).toMatch(/screenshot baseline/);
      expect(out).toMatch(/\/dashboard is the success URL/);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('emits gate.evaluated audit events even in TRUST mode (W3-T5/B1 contract)', async () => {
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runTest({
        cwd: tmpDir,
        description: 'user can sign up',
        mode: 'TRUST',
        llm: seedHappyPath(),
        storage,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      const events = (
        storage.db
          .prepare('SELECT event FROM audit_log WHERE workflow_id = ? ORDER BY id')
          .all(result.workflowId) as Array<{ event: string }>
      ).map((r) => r.event);
      expect(events.filter((e) => e === 'gate.evaluated')).toHaveLength(2);
      expect(events.filter((e) => e === 'gate.passed')).toHaveLength(2);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('emits the canonical orchestrator event sequence to onEvent', async () => {
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runTest({
        cwd: tmpDir,
        description: 'user can sign up',
        llm: seedHappyPath(),
        storage,
      });
      const kinds = (result.events ?? []).map((e) => e.kind);
      expect(kinds[0]).toBe('workflow_started');
      expect(kinds.at(-1)).toBe('workflow_finished');
      expect(kinds.filter((k) => k === 'skill_completed').length).toBe(4);
      expect(kinds.filter((k) => k === 'gate_evaluated').length).toBe(2);
    } finally {
      writeSpy.mockRestore();
    }
  });
});

describe('runTest — JSON / NDJSON streaming', () => {
  it('emits NDJSON to stdout when --json is set', async () => {
    const lines: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      lines.push(typeof chunk === 'string' ? chunk : chunk.toString('utf-8'));
      return true;
    });
    try {
      const result = await runTest({
        cwd: tmpDir,
        description: 'user can sign up',
        json: true,
        llm: seedHappyPath(),
        storage,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      // Every emitted line should parse as JSON.
      const ndjsonLines = lines.filter((l) => l.trim().length > 0);
      for (const line of ndjsonLines) {
        const trimmed = line.trim();
        expect(() => JSON.parse(trimmed) as unknown).not.toThrow();
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        expect(typeof parsed['kind']).toBe('string');
      }
      // First line is workflow_started, last is workflow_finished.
      const kinds = ndjsonLines.map((l) => (JSON.parse(l.trim()) as { kind: string }).kind);
      expect(kinds[0]).toBe('workflow_started');
      expect(kinds.at(-1)).toBe('workflow_finished');
    } finally {
      writeSpy.mockRestore();
    }
  });
});

describe('runTest — failure handling', () => {
  it('returns a specific nonzero error without publication or execution for invalid generated code', async () => {
    const adapter = new PlaywrightSubprocessAdapter({
      storage,
      auditLogger: new AuditLogger(storage.db),
    });
    const run = vi.spyOn(adapter, 'run').mockRejectedValue(new Error('Unexpected execution'));
    try {
      const result = await runTest({
        cwd: tmpDir,
        description: 'signup',
        llm: seedHappyPath(true),
        storage,
        run: true,
        executionAdapter: adapter,
        quiet: true,
      });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.generation.validation_failed');
      expect(result.filesWritten).toEqual([]);
      expect(run).not.toHaveBeenCalled();
      expect(result.events?.at(-1)).toMatchObject({ kind: 'workflow_finished', status: 'failed' });
      expect(existsSync(path.join(tmpDir, 'tests/auth/signup/email-password-signup.spec.ts'))).toBe(
        false,
      );
    } finally {
      run.mockRestore();
    }
  });

  it('makes validated files available before --run and retains execution truth on completed resume', async () => {
    const adapter = new PlaywrightSubprocessAdapter({
      storage,
      auditLogger: new AuditLogger(storage.db),
    });
    const run = vi.spyOn(adapter, 'run').mockImplementation(async ({ workflowId }) => {
      expect(
        readFileSync(path.join(tmpDir, 'tests/auth/signup/email-password-signup.spec.ts'), 'utf8'),
      ).toContain(`workflow: ${workflowId}`);
      expect(existsSync(path.join(tmpDir, `.qaira/specs/${workflowId}/DesignSpec.json`))).toBe(
        true,
      );
      return {
        runRow: {
          id: ulid(),
          workflowId,
          testPattern: null,
          status: 'passed',
          passedCount: 3,
          failedCount: 0,
          skippedCount: 0,
          flakyCount: 0,
          durationMs: 1,
          artifactsPath: tmpDir,
          startedAt: '2026-01-01T00:00:00Z',
          finishedAt: '2026-01-01T00:00:01Z',
        },
        testResults: [],
        artifactsPath: tmpDir,
        report: {},
      };
    });
    try {
      const first = await runTest({
        cwd: tmpDir,
        description: 'signup',
        llm: seedHappyPath(),
        storage,
        run: true,
        executionAdapter: adapter,
        quiet: true,
      });
      expect(first.exitCode).toBe(ExitCode.SUCCESS);
      expect(run).toHaveBeenCalledOnce();
      const resumed = await runTest({
        cwd: tmpDir,
        description: 'ignored',
        workflowId: first.workflowId!,
        llm: new MockLlmClient(),
        storage,
        executionAdapter: adapter,
        quiet: true,
      });
      expect(resumed.exitCode).toBe(ExitCode.SUCCESS);
      expect(resumed.runSummary).toEqual(first.runSummary);
      expect(resumed.filesWritten).toEqual([]);
      expect(run).toHaveBeenCalledOnce();
    } finally {
      run.mockRestore();
    }
  });

  // Defect 11: `test --run` must execute only the files this workflow wrote.
  it('--run executes only the generated spec; a pre-existing failing spec appears nowhere', async () => {
    // A pre-existing, failing user spec that Qaira did not write.
    mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
    writeFileSync(path.join(tmpDir, 'tests', 'auth.spec.ts'), '// hand-written, failing\n');
    const filteringScript = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../../../runtime/test/fixtures/playwright/mock-playwright-filtering.mjs',
    );
    const adapter = new PlaywrightSubprocessAdapter({
      storage,
      auditLogger: new AuditLogger(storage.db),
    });
    const realRun = adapter.run.bind(adapter);
    const run = vi
      .spyOn(adapter, 'run')
      .mockImplementation((o) => realRun({ ...o, command: ['node', filteringScript] }));
    const chunks: string[] = [];
    const out = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
      chunks.push(typeof c === 'string' ? c : c.toString('utf-8'));
      return true;
    });
    const previous = process.env['QAIRA_MOCK_FAILING_FILES'];
    process.env['QAIRA_MOCK_FAILING_FILES'] = 'auth.spec.ts';
    try {
      const result = await runTest({
        cwd: tmpDir,
        description: 'signup',
        llm: seedHappyPath(),
        storage,
        run: true,
        executionAdapter: adapter,
      });
      const generated = 'tests/auth/signup/email-password-signup.spec.ts';

      expect(run).toHaveBeenCalledOnce();
      expect(run.mock.calls[0]![0].files).toEqual([generated]);
      expect(run.mock.calls[0]![0].pattern).toBeUndefined();

      // Results: only the generated spec ran.
      const rows = storage.db
        .prepare(
          `SELECT tr.test_file AS testFile, tr.status FROM test_results tr
             JOIN runs r ON r.id = tr.run_id WHERE r.workflow_id = ?`,
        )
        .all(result.workflowId) as Array<{ testFile: string; status: string }>;
      expect(rows).toEqual([
        { testFile: 'auth/signup/email-password-signup.spec.ts', status: 'passed' },
      ]);

      // Summary: counts match the generated tests exactly, per file.
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.runSummary).toMatchObject({ passedCount: 1, failedCount: 0, skippedCount: 0 });
      expect(result.runSummary?.files).toEqual([
        { file: generated, passed: 1, failed: 0, flaky: 0, skipped: 0, total: 1 },
      ]);
      const text = chunks.join('');
      expect(text).toContain(`${generated}: 1 passed, 0 failed`);
      expect(text).not.toMatch(/(^|[\\/ ])auth\.spec\.ts/m);

      // Defects: nothing filed, and no defect.create call at all.
      const defectEvents = storage.db
        .prepare(
          `SELECT COUNT(*) AS n FROM audit_log WHERE workflow_id = ? AND skill_id = 'defect.create'`,
        )
        .get(result.workflowId) as { n: number };
      expect(defectEvents.n).toBe(0);
    } finally {
      if (previous === undefined) delete process.env['QAIRA_MOCK_FAILING_FILES'];
      else process.env['QAIRA_MOCK_FAILING_FILES'] = previous;
      out.mockRestore();
      run.mockRestore();
    }
  });

  it('never files a defect for a failure in a spec the workflow did not generate', async () => {
    mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
    writeFileSync(path.join(tmpDir, 'tests', 'auth.spec.ts'), '// hand-written, failing\n');
    const filteringScript = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../../../runtime/test/fixtures/playwright/mock-playwright-filtering.mjs',
    );
    const adapter = new PlaywrightSubprocessAdapter({
      storage,
      auditLogger: new AuditLogger(storage.db),
    });
    const realRun = adapter.run.bind(adapter);
    // Simulate a selection regression: drop the file list so the whole suite runs.
    const run = vi.spyOn(adapter, 'run').mockImplementation((o) => {
      const { files: _files, ...rest } = o;
      return realRun({ ...rest, command: ['node', filteringScript] });
    });
    const llm = seedHappyPath();
    llm.enqueue({
      toolCalls: [
        {
          id: 't_classify',
          name: 'submit',
          input: {
            classification: {
              category: 'real_failure',
              confidence: 0.9,
              reasoning: 'assertion mismatch',
              suggestedAction: 'create_defect',
              signals: ['s'],
            },
            selfReportedConfidence: 0.9,
          },
        },
      ],
    });
    const printed: string[] = [];
    const out = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
      printed.push(String(c));
      return true;
    });
    const previous = process.env['QAIRA_MOCK_FAILING_FILES'];
    process.env['QAIRA_MOCK_FAILING_FILES'] = 'auth.spec.ts';
    try {
      const result = await runTest({
        cwd: tmpDir,
        description: 'signup',
        llm,
        storage,
        run: true,
        executionAdapter: adapter,
      });
      // `test --run` reports what the AI decided, like `qaira run` (OpenAI live run).
      expect(printed.join('')).toMatch(/Classification\n[\s\S]*real failure \(0\.90\)/);
      const events = storage.db
        .prepare(`SELECT skill_id, payload_json FROM audit_log WHERE workflow_id = ? ORDER BY id`)
        .all(result.workflowId) as Array<{ skill_id: string | null; payload_json: string }>;
      const kinds = events
        .filter((e) => e.skill_id === 'defect.create')
        .map((e) => (JSON.parse(e.payload_json) as { kind?: string }).kind);
      expect(kinds).toContain('defect_triage.defect_skipped_not_generated');
      expect(kinds).not.toContain('defect');
      expect(events.some((e) => e.payload_json.includes('"kind":"defect"'))).toBe(false);
      expect(result.runSummary?.otherResults).toBe(1);
    } finally {
      if (previous === undefined) delete process.env['QAIRA_MOCK_FAILING_FILES'];
      else process.env['QAIRA_MOCK_FAILING_FILES'] = previous;
      out.mockRestore();
      run.mockRestore();
    }
  });

  // Defect 3: an existing hand-written spec is never overwritten unless --force.
  it('refuses to overwrite a hand-written spec, and --force overwrites it with an audit record', async () => {
    const target = path.join(tmpDir, 'tests/auth/signup/email-password-signup.spec.ts');
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, '// my own hand-written test\n');
    const quiet = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const quietErr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const refused = await runTest({
        cwd: tmpDir,
        description: 'signup',
        llm: seedHappyPath(),
        storage,
      });
      expect(refused.exitCode).not.toBe(ExitCode.SUCCESS);
      expect(refused.error?.message ?? '').toMatch(/not written by Qaira.*--force/s);
      expect(readFileSync(target, 'utf8')).toBe('// my own hand-written test\n');

      const forced = await runTest({
        cwd: tmpDir,
        description: 'signup',
        llm: seedHappyPath(),
        storage,
        force: true,
      });
      expect(forced.exitCode).toBe(ExitCode.SUCCESS);
      expect(readFileSync(target, 'utf8')).toMatch(/^\/\/ Generated by Qaira/);
      const published = storage.db
        .prepare(
          `SELECT payload_json FROM audit_log WHERE workflow_id = ? AND event = 'generation.published'`,
        )
        .get(forced.workflowId) as { payload_json: string };
      expect(JSON.parse(published.payload_json)).toMatchObject({
        overwritten: [
          {
            path: 'tests/auth/signup/email-password-signup.spec.ts',
            previousGeneratedByQaira: false,
          },
        ],
      });
    } finally {
      quiet.mockRestore();
      quietErr.mockRestore();
    }
  });

  it('returns INTERNAL exit code when a skill chain fails (no LLM responses queued)', async () => {
    // Empty queue → first skill call throws → workflow fails.
    const writeSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runTest({
        cwd: tmpDir,
        description: 'something',
        llm: new MockLlmClient(),
        storage,
      });
      // Mode default is LITE; failed status maps to INTERNAL unless
      // reason looks LLM-shaped — "no responses queued" doesn't match.
      expect(result.exitCode).toBe(ExitCode.INTERNAL);
      expect(result.error?.code).toBe('qaira.test.workflow_failed');
    } finally {
      stdoutSpy.mockRestore();
      writeSpy.mockRestore();
    }
  });
});

describe('runTest — quiet mode', () => {
  it('does not write to stdout when quiet is true', async () => {
    const writes: string[] = [];
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      writes.push(typeof chunk === 'string' ? chunk : chunk.toString('utf-8'));
      return true;
    });
    try {
      const result = await runTest({
        cwd: tmpDir,
        description: 'user can sign up',
        quiet: true,
        llm: seedHappyPath(),
        storage,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      // Even in quiet mode artifact persistence runs; we just suppress streaming.
      // No "▸" line should have been streamed.
      expect(writes.join('').includes('▸')).toBe(false);
    } finally {
      writeSpy.mockRestore();
    }
  });
});

describe('runTest — --workflow resume', () => {
  // OpenAI live run (O17): resuming a workflow whose (stopped) process still
  // held the lease exited 5, as if Qaira had crashed.
  it('exits 1 with the lease expiry when another process holds the workflow', async () => {
    const id = ulid();
    storage.db
      .prepare(
        `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at,
           lease_owner, lease_expires_at)
         VALUES (?, 'test', '{}', 'design', 'LITE', 'running', ?, ?, 'other', ?)`,
      )
      .run(id, '2026-10-17T00:00:00Z', '2026-10-17T00:00:00Z', '2999-01-01T00:00:00.000Z');
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runTest({
        cwd: tmpDir,
        description: 'ignored on resume',
        workflowId: id,
        llm: new MockLlmClient(),
        storage,
      });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.orchestrator.already_running');
      expect(result.error?.message).toContain('2999-01-01T00:00:00.000Z');
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('resumes a completed workflow by id (no-op) instead of starting fresh', async () => {
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      // 1. Run a workflow to completion.
      const first = await runTest({
        cwd: tmpDir,
        description: 'user can sign up with email and password',
        llm: seedHappyPath(),
        storage,
      });
      expect(first.exitCode).toBe(ExitCode.SUCCESS);
      const wfId = first.workflowId!;
      const spec = first.filesWritten!.find((file) => file.endsWith('.spec.ts'))!;
      writeFileSync(path.join(tmpDir, spec), '// manual edit after completion');

      const workflowsBefore = (
        storage.db.prepare('SELECT COUNT(*) AS n FROM workflows').get() as { n: number }
      ).n;

      // 2. Resume by id with a FRESH (empty) LLM — a resume of a terminal
      //    workflow must NOT make any new skill calls; it replays the
      //    stored outcome. If resume wrongly started fresh, the empty
      //    MockLlm would throw "no responses queued".
      const resumed = await runTest({
        cwd: tmpDir,
        description: 'ignored on resume',
        workflowId: wfId,
        llm: new MockLlmClient(),
        storage,
      });

      expect(resumed.exitCode).toBe(ExitCode.SUCCESS);
      expect(resumed.workflowId).toBe(wfId);
      expect(resumed.filesWritten).toEqual([]);
      expect(readFileSync(path.join(tmpDir, spec), 'utf8')).toBe('// manual edit after completion');

      // 3. No NEW workflow row was created — resume reused the same id.
      const workflowsAfter = (
        storage.db.prepare('SELECT COUNT(*) AS n FROM workflows').get() as { n: number }
      ).n;
      expect(workflowsAfter).toBe(workflowsBefore);
    } finally {
      writeSpy.mockRestore();
    }
  });

  it('surfaces not_found when resuming an unknown workflow id', async () => {
    const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runTest({
        cwd: tmpDir,
        description: 'ignored',
        workflowId: '01ZZZZZZZZZZZZZZZZZZZZZZZZ',
        llm: new MockLlmClient(),
        storage,
      });
      // A bad --workflow id is a clean USER_ERROR, not a stack trace.
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.test.workflow_not_found');
    } finally {
      writeSpy.mockRestore();
    }
  });
});

// Defect 18: the same failure is classified the same way by `qaira run` and `qaira test --run`.
describe('classification is the same from run and test --run', () => {
  const LOCATOR_TIMEOUT =
    "TimeoutError: locator.click: Timeout 3000ms exceeded.\nCall log:\n  - waiting for locator('#login-button')\n";
  const filteringScript = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../../../runtime/test/fixtures/playwright/mock-playwright-filtering.mjs',
  );

  function classifyAnswer(category: string, suggestedAction: string) {
    return {
      toolCalls: [
        {
          id: 't_classify',
          name: 'submit',
          input: {
            classification: {
              category,
              confidence: 0.82,
              reasoning: 'model answer',
              suggestedAction,
              signals: ['timeout'],
            },
            selfReportedConfidence: 0.82,
          },
        },
      ],
    };
  }

  function adapterFor(store: Storage, dropFiles: boolean): PlaywrightSubprocessAdapter {
    const adapter = new PlaywrightSubprocessAdapter({
      storage: store,
      auditLogger: new AuditLogger(store.db),
    });
    const realRun = adapter.run.bind(adapter);
    vi.spyOn(adapter, 'run').mockImplementation((o) => {
      const { files: _files, ...rest } = o;
      return realRun({ ...(dropFiles ? rest : o), command: ['node', filteringScript] });
    });
    return adapter;
  }

  function classifyCall(llm: MockLlmClient) {
    const call = llm.allCalls().find((c) => c.opts.userPrompt.includes('Classify this failure.'));
    expect(call, 'classify.result was called').toBeDefined();
    return call!.opts;
  }

  function storedCategory(store: Storage, workflowId: string): string {
    const row = store.db
      .prepare(
        `SELECT tr.classification_json AS c FROM test_results tr JOIN runs r ON r.id = tr.run_id
          WHERE r.workflow_id = ? AND tr.status = 'failed'`,
      )
      .get(workflowId) as { c: string };
    return (JSON.parse(row.c) as { classification: { category: string } }).classification.category;
  }

  it('sends identical classifier input and stores the same category', async () => {
    const handWritten = "// hand-written\nimport { test } from '@playwright/test';\n";
    const env = {
      QAIRA_MOCK_FAILING_FILES: process.env['QAIRA_MOCK_FAILING_FILES'],
      QAIRA_MOCK_FAILURE_MESSAGE: process.env['QAIRA_MOCK_FAILURE_MESSAGE'],
    };
    process.env['QAIRA_MOCK_FAILING_FILES'] = 'auth.spec.ts';
    process.env['QAIRA_MOCK_FAILURE_MESSAGE'] = LOCATOR_TIMEOUT;
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const runDir = mkdtempSync(path.join(tmpdir(), 'qaira-run-cmd-'));
    let runStorage: Storage | undefined;
    try {
      // `qaira test --run`: the model (sampling) says "flaky".
      mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
      writeFileSync(path.join(tmpDir, 'tests', 'auth.spec.ts'), handWritten);
      const testLlm = seedHappyPath();
      testLlm.enqueue(classifyAnswer('flaky', 'retry'));
      const viaTest = await runTest({
        cwd: tmpDir,
        description: 'signup',
        llm: testLlm,
        storage,
        run: true,
        executionAdapter: adapterFor(storage, true),
      });

      // `qaira run` on a separate copy of the same project: the model says "locator_broken".
      installPlaywrightTypeFixture(runDir);
      runInit({ cwd: runDir, nonInteractive: true, force: true });
      mkdirSync(path.join(runDir, 'tests'), { recursive: true });
      writeFileSync(path.join(runDir, 'tests', 'auth.spec.ts'), handWritten);
      runStorage = Storage.open(path.join(runDir, '.qaira', 'workflows.db'), {
        skipMigrations: true,
      });
      const runLlm = new MockLlmClient();
      runLlm.enqueue(classifyAnswer('locator_broken', 'heal_locator'));
      const viaRun = await runRun({
        cwd: runDir,
        llm: runLlm,
        storage: runStorage,
        executionAdapter: adapterFor(runStorage, false),
        noHeal: true,
      });

      const a = classifyCall(testLlm);
      const b = classifyCall(runLlm);
      expect(a.temperature).toBe(0);
      expect(b.temperature).toBe(0);
      expect(a.systemPrompt).toBe(b.systemPrompt);
      expect(a.userPrompt).toBe(b.userPrompt);

      expect(storedCategory(storage, viaTest.workflowId!)).toBe('locator_broken');
      expect(storedCategory(runStorage, viaRun.workflowId!)).toBe('locator_broken');
    } finally {
      for (const [k, v] of Object.entries(env)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      out.mockRestore();
      runStorage?.close();
      rmSync(runDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

// Defect 20: a key the provider rejects gives one plain message and exit 4.
describe('runTest — provider rejects the API key', () => {
  it('prints the plain message, exits 4, and keeps the request id for --verbose / --json', async () => {
    const reject401 = async (): Promise<Response> =>
      new Response(
        JSON.stringify({
          type: 'error',
          error: { type: 'authentication_error', message: 'invalid x-api-key' },
          request_id: 'req_011ABC',
        }),
        {
          status: 401,
          headers: { 'content-type': 'application/json', 'request-id': 'req_011ABC' },
        },
      );
    const out: string[] = [];
    const capture = (chunk: unknown): boolean => {
      out.push(typeof chunk === 'string' ? chunk : String(chunk));
      return true;
    };
    const so = vi.spyOn(process.stdout, 'write').mockImplementation(capture);
    const se = vi.spyOn(process.stderr, 'write').mockImplementation(capture);
    let result: Awaited<ReturnType<typeof runTest>>;
    try {
      result = await runTest({
        cwd: tmpDir,
        description: 'user can sign up',
        llm: new LlmClient({ apiKey: 'sk-ant-revoked', fetch: reject401, maxRetries: 0 }),
        storage,
      });
    } finally {
      so.mockRestore();
      se.mockRestore();
    }
    const plain = 'API key rejected by Anthropic (401). Check or rotate ANTHROPIC_API_KEY.';
    expect(result.exitCode).toBe(ExitCode.LLM_ERROR);
    expect(result.error).toEqual({
      code: 'qaira.llm.api_key_rejected',
      message: plain,
      requestId: 'req_011ABC',
    });
    const printed = out.join('');
    // The command's own output says only that it failed; the message is printed once,
    // by the final error line below (defect 9a).
    expect(printed).not.toContain(plain);
    expect(printed).not.toContain('authentication_error');
    // Human output: request id only with --verbose.
    // Defect 9a: the code is for --verbose / --json; humans get the message.
    expect(formatCommandError(result.error!, false)).toBe(`✗ ${plain}\n`);
    expect(formatCommandError(result.error!, true)).toContain('request id: req_011ABC');
    // --json keeps it.
    const json = JSON.parse(serializeCliOutput('test', result, 'json')) as {
      error: { requestId?: string; category: string };
    };
    expect(json.error).toMatchObject({ requestId: 'req_011ABC', category: 'llm' });
  });
});

// Defect 9a: a failure's message is printed once, not by both the progress
// renderer and the final error line. The code stays in --verbose and --json.
describe('runTest — failure message printed once', () => {
  function count(haystack: string, needle: string): number {
    return haystack.split(needle).length - 1;
  }

  async function humanOutput(
    run: () => ReturnType<typeof runTest>,
  ): Promise<{ text: string; result: Awaited<ReturnType<typeof runTest>> }> {
    const out: string[] = [];
    const capture = (chunk: unknown): boolean => {
      out.push(typeof chunk === 'string' ? chunk : String(chunk));
      return true;
    };
    const so = vi.spyOn(process.stdout, 'write').mockImplementation(capture);
    const se = vi.spyOn(process.stderr, 'write').mockImplementation(capture);
    try {
      const result = await run();
      // What the CLI adds after the command returns (index.ts finishCommand).
      if (result.error !== undefined) out.push(formatCommandError(result.error, false));
      return { text: out.join(''), result };
    } finally {
      so.mockRestore();
      se.mockRestore();
    }
  }

  it('a workflow failure (rejected key) prints its message exactly once', async () => {
    const reject401 = async (): Promise<Response> =>
      new Response(
        JSON.stringify({
          type: 'error',
          error: { type: 'authentication_error', message: 'invalid x-api-key' },
        }),
        { status: 401, headers: { 'content-type': 'application/json' } },
      );
    const { text, result } = await humanOutput(() =>
      runTest({
        cwd: tmpDir,
        description: 'user can sign up',
        llm: new LlmClient({ apiKey: 'sk-ant-revoked', fetch: reject401, maxRetries: 0 }),
        storage,
      }),
    );
    const message = 'API key rejected by Anthropic (401). Check or rotate ANTHROPIC_API_KEY.';
    expect(count(text, message)).toBe(1);
    expect(text).not.toContain('qaira.llm.api_key_rejected');
    expect(text).toContain('Workflow failed');
    expect(formatCommandError(result.error!, true)).toContain('qaira.llm.api_key_rejected');
    expect(serializeCliOutput('test', result, 'json')).toContain('qaira.llm.api_key_rejected');
  });

  it('a missing key prints its message exactly once', async () => {
    const saved = process.env['ANTHROPIC_API_KEY'];
    delete process.env['ANTHROPIC_API_KEY'];
    try {
      const { text, result } = await humanOutput(() =>
        runTest({ cwd: tmpDir, description: 'user can sign up', storage }),
      );
      expect(result.error?.code).toBe('qaira.llm.api_key_missing');
      expect(count(text, result.error!.message)).toBe(1);
      expect(text).not.toContain('qaira.llm.api_key_missing');
    } finally {
      if (saved !== undefined) process.env['ANTHROPIC_API_KEY'] = saved;
    }
  });
});
