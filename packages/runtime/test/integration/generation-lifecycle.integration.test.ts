import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ulid, type WorkflowState } from '@qaira/shared';
import { AuditLogger } from '../../src/audit/audit-logger.js';
import { PlaywrightSubprocessAdapter } from '../../src/execution/playwright-adapter.js';
import { createGeneratedTestPreparer } from '../../src/generation/prepare.js';
import { Orchestrator, type OrchestratorEvent } from '../../src/orchestrator/orchestrator.js';
import type { SkillRegistry } from '../../src/orchestrator/state-handlers/types.js';
import { Storage } from '../../src/storage/db.js';
import { WorkflowsRepository } from '../../src/storage/repositories/workflows.js';
import { MockLlmClient } from '../../src/test-helpers/mock-llm-client.js';
import { installPlaywrightTypeFixture } from '../../src/test-helpers/generated-tests.js';

const code = `import { test, expect } from '@playwright/test';
test('S1: observable behavior', async ({ page }) => { await page.goto('/login'); await expect(page.getByRole('button')).toBeVisible(); });`;
const design = { feature: 'login', scenarios: [{ id: 'S1', name: 'observable behavior' }] };
const skills: SkillRegistry = Object.fromEntries(
  [
    ['requirements.intake', 'REQUIREMENTS'],
    ['risk.score', 'REQUIREMENTS'],
    ['design.web', 'DESIGN'],
    ['write.web', 'WRITING'],
  ].map(([id, phase]) => [
    id,
    {
      id,
      phase,
      description: 'fixture',
      modelTier: 2,
      inputSchema: z.unknown(),
      outputSchema: z.record(z.string(), z.unknown()),
      allowedTools: [],
      systemPrompt: () => '',
      userPrompt: () => '',
      confidenceFn: () => 0.95,
    },
  ]),
);
let cwd: string;
let storage: Storage;
let audit: AuditLogger;
let llm: MockLlmClient;
let adapter: PlaywrightSubprocessAdapter;
let events: OrchestratorEvent[];
let created: string[];

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'qaira-generation-'));
  installPlaywrightTypeFixture(cwd);
  storage = Storage.open(':memory:');
  audit = new AuditLogger(storage.db);
  llm = new MockLlmClient();
  adapter = new PlaywrightSubprocessAdapter({ storage, auditLogger: audit });
  vi.spyOn(adapter, 'run').mockImplementation(async ({ workflowId }) => ({
    runRow: {
      id: ulid(),
      workflowId,
      testPattern: null,
      status: 'passed',
      passedCount: 1,
      failedCount: 0,
      skippedCount: 0,
      flakyCount: 0,
      durationMs: 1,
      artifactsPath: cwd,
      startedAt: '2026-01-01T00:00:00Z',
      finishedAt: '2026-01-01T00:00:01Z',
    },
    testResults: [],
    artifactsPath: cwd,
    report: {},
  }));
  events = [];
  created = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  storage.close();
  rmSync(cwd, { recursive: true, force: true });
});

function output(contents = code, filePath = 'tests/login.spec.ts'): Record<string, unknown> {
  return { files: [{ kind: 'spec', path: filePath, contents, scenarioIds: ['S1'] }] };
}
function seed(contents = code, filePath = 'tests/login.spec.ts'): void {
  for (const input of [
    { requirements: [{ id: 'R1', text: 'login' }], detectedFeatureName: 'login' },
    { score: 'LOW', factors: [] },
    { designSpec: design },
    output(contents, filePath),
  ])
    llm.enqueue({ toolCalls: [{ id: ulid(), name: 'submit', input }] });
}
function orchestrator(publish = true): Orchestrator {
  return new Orchestrator({
    storage,
    auditLogger: audit,
    llm,
    skills,
    executionAdapter: adapter,
    ...(publish
      ? {
          prepareGeneratedTests: createGeneratedTestPreparer({
            cwd,
            version: '0.5.3',
            onPublished: (result) => created.push(...result.created),
          }),
        }
      : {}),
  });
}
function start(
  opts: {
    run?: boolean;
    publish?: boolean;
    onEvent?: (event: OrchestratorEvent) => void;
    signal?: AbortSignal;
  } = {},
) {
  return orchestrator(opts.publish ?? true).startWorkflow({
    command: 'test',
    mode: 'LITE',
    args: { cwd, testDir: 'tests', description: 'login', run: opts.run ?? false },
    onEvent: (event) => {
      events.push(event);
      opts.onEvent?.(event);
    },
    ...(opts.signal ? { cancelSignal: opts.signal } : {}),
  });
}
function eventNames(id: string): string[] {
  return (
    storage.db.prepare('SELECT event FROM audit_log WHERE workflow_id = ? ORDER BY id').all(id) as {
      event: string;
    }[]
  ).map((row) => row.event);
}
function stored(state: WorkflowState, contents = code) {
  const workflow = new WorkflowsRepository(storage.db).create({
    id: ulid(),
    command: 'test',
    args: { cwd, testDir: 'tests', run: state === 'running' },
    state,
    mode: 'LITE',
    status: state === 'completed' ? 'succeeded' : 'running',
    blockedReason: null,
    cost: { tokens: 0, usdCents: 0 },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: null,
  });
  const prior = { 'design.web': { designSpec: design }, 'write.web': output(contents) };
  for (const [skillId, value] of Object.entries(prior))
    audit.append({
      workflowId: workflow.id,
      phase: 'WRITING',
      skillId,
      event: 'artifact.created',
      payload: { kind: 'skill_output', skillId, output: value },
      actor: 'system',
    });
  return { workflow, prior, auditLogger: audit, purpose: 'generation' as const };
}

describe('generation validation/publication lifecycle', () => {
  it('validates and publishes before workflow.completed, without executing by default', async () => {
    seed();
    const result = await start();
    expect(result.status).toBe('succeeded');
    expect(adapter.run).not.toHaveBeenCalled();
    expect(created).toHaveLength(2);
    const file = readFileSync(path.join(cwd, 'tests/login.spec.ts'), 'utf8');
    expect(file).toContain(`// Generated by Qaira v0.5.3 (workflow: ${result.workflowId})`);
    const names = eventNames(result.workflowId);
    expect(names.indexOf('generation.validated')).toBeLessThan(
      names.indexOf('generation.published'),
    );
    expect(names.indexOf('generation.published')).toBeLessThan(names.indexOf('workflow.completed'));
    // Live test: evidence bundles were empty because nothing was recorded as an
    // artifact. The DesignSpec Qaira publishes is; generated tests are not.
    const artifacts = storage.db
      .prepare('SELECT type, path FROM artifacts WHERE workflow_id = ?')
      .all(result.workflowId);
    expect(artifacts).toEqual([
      { type: 'DesignSpec', path: `.qaira/specs/${result.workflowId}/DesignSpec.json` },
    ]);
    expect(
      events.some(
        (event) => event.kind === 'generation_validated' && event.report.compiler.performed,
      ),
    ).toBe(true);
    expect(audit.verifyChain().valid).toBe(true);
  });

  const VALIDATION = 'qaira.generation.validation_failed';
  it.each([
    ['syntax', code + '\nconst broken = ;', 'tests/login.spec.ts', VALIDATION],
    ['semantic', code.replace("goto('/login')", 'goto(123)'), 'tests/login.spec.ts', VALIDATION],
    [
      'assertion',
      "import { test } from '@playwright/test'; test('empty', () => {});",
      'tests/login.spec.ts',
      VALIDATION,
    ],
    ['import', "import fs from 'node:fs';\n" + code, 'tests/login.spec.ts', VALIDATION],
    // Defect 3: an unsafe path now fails the GeneratedFile schema itself, before
    // the compiler-based validation runs, and the reason names the path.
    ['traversal', code, '../escape.ts', 'qaira.generation.output_invalid'],
  ])(
    'blocks %s failures before publication, execution and success',
    async (_name, contents, filePath, expectedCode) => {
      seed(contents, filePath);
      // The writer's one repair attempt (live test H2) returns the same invalid code.
      llm.enqueue({
        toolCalls: [{ id: ulid(), name: 'submit', input: output(contents, filePath) }],
      });
      const result = await start({ run: true });
      expect(result.status).toBe('failed');
      expect(result.blockedReason).toContain(expectedCode);
      if (expectedCode !== VALIDATION) expect(result.blockedReason).toContain(filePath);
      expect(adapter.run).not.toHaveBeenCalled();
      expect(existsSync(path.join(cwd, '.qaira'))).toBe(false);
      expect(eventNames(result.workflowId)).not.toContain('workflow.completed');
      expect(audit.verifyChain().valid).toBe(true);
    },
  );

  it('publishes before --run and rechecks disk contents at the execution boundary', async () => {
    seed();
    let publishedAtRunning = false;
    const result = await start({
      run: true,
      onEvent: (event) => {
        if (event.kind === 'state_changed' && event.to === 'running') {
          publishedAtRunning =
            existsSync(path.join(cwd, 'tests/login.spec.ts')) &&
            existsSync(path.join(cwd, `.qaira/specs/${event.workflowId}/DesignSpec.json`));
        }
      },
    });
    expect(result.status).toBe('succeeded');
    expect(publishedAtRunning).toBe(true);
    expect(adapter.run).toHaveBeenCalledOnce();
    expect(created).toHaveLength(2);
    expect(
      eventNames(result.workflowId).filter((event) => event === 'generation.validated'),
    ).toHaveLength(2);
  });

  it('does not overwrite conflicts or publish the remainder of a conflicting batch', async () => {
    mkdirSync(path.join(cwd, 'tests'));
    writeFileSync(path.join(cwd, 'tests/login.spec.ts'), '// manual test');
    seed();
    const result = await start({ run: true });
    expect(result.blockedReason).toContain('qaira.generation.file_conflict');
    expect(readFileSync(path.join(cwd, 'tests/login.spec.ts'), 'utf8')).toBe('// manual test');
    expect(existsSync(path.join(cwd, '.qaira'))).toBe(false);
    expect(adapter.run).not.toHaveBeenCalled();
  });

  it('refuses symlinked metadata directories', async () => {
    mkdirSync(path.join(cwd, 'external'));
    symlinkSync(path.join(cwd, 'external'), path.join(cwd, '.qaira'), 'junction');
    seed();
    const result = await start();
    expect(result.blockedReason).toContain('qaira.generation.unsafe_path');
    expect(existsSync(path.join(cwd, 'external/specs'))).toBe(false);
  });

  it('keeps default runtime embedding read-only and refuses execution without a publisher', async () => {
    seed();
    const generated = await start({ publish: false });
    expect(generated.status).toBe('succeeded');
    expect(existsSync(path.join(cwd, 'tests'))).toBe(false);
    seed();
    const executed = await start({ publish: false, run: true });
    expect(executed.blockedReason).toContain('qaira.generation.publisher_required');
    expect(adapter.run).not.toHaveBeenCalled();
  });

  it('cancels after validation without publishing or reporting success', async () => {
    const controller = new AbortController();
    seed();
    const result = await start({
      signal: controller.signal,
      onEvent: (event) => {
        if (event.kind === 'generation_validated') controller.abort();
      },
    });
    expect(result.status).toBe('cancelled');
    expect(created).toEqual([]);
    expect(adapter.run).not.toHaveBeenCalled();
  });
});

describe('generation resume boundaries', () => {
  it('resumes a partial ready_to_run publication using only missing files', async () => {
    const context = stored('ready_to_run');
    await createGeneratedTestPreparer({ cwd, version: '0.5.3' })(context);
    const designPath = path.join(cwd, `.qaira/specs/${context.workflow.id}/DesignSpec.json`);
    const designBefore = readFileSync(designPath, 'utf8');
    unlinkSync(path.join(cwd, 'tests/login.spec.ts'));
    const result = await orchestrator().resumeWorkflow(context.workflow.id);
    expect(result.status).toBe('succeeded');
    expect(created).toEqual(['tests/login.spec.ts']);
    expect(readFileSync(designPath, 'utf8')).toBe(designBefore);
    expect(llm.callCount()).toBe(0);
  });

  it('keeps completed resume read-only even when the test was manually edited', async () => {
    const context = stored('completed');
    mkdirSync(path.join(cwd, 'tests'));
    writeFileSync(path.join(cwd, 'tests/login.spec.ts'), '// manual edit');
    const before = eventNames(context.workflow.id);
    const result = await orchestrator().resumeWorkflow(context.workflow.id);
    expect(result.status).toBe('succeeded');
    expect(created).toEqual([]);
    expect(eventNames(context.workflow.id)).toEqual(before);
    expect(readFileSync(path.join(cwd, 'tests/login.spec.ts'), 'utf8')).toBe('// manual edit');
  });

  it.each(['invalid', 'missing', 'provenance'])(
    'blocks %s artifacts on running resume without rewriting them',
    async (kind) => {
      const context = stored('running');
      await createGeneratedTestPreparer({ cwd, version: '0.5.3' })(context);
      const file = path.join(cwd, 'tests/login.spec.ts');
      const original = readFileSync(file, 'utf8');
      const changed =
        kind === 'invalid'
          ? original.replace("goto('/login')", 'goto(123)')
          : '// manual replacement';
      if (kind === 'missing') unlinkSync(file);
      else writeFileSync(file, changed);
      const result = await orchestrator().resumeWorkflow(context.workflow.id);
      expect(result.status).toBe('failed');
      expect(adapter.run).not.toHaveBeenCalled();
      expect(created).toEqual([]);
      if (kind === 'missing') expect(existsSync(file)).toBe(false);
      else expect(readFileSync(file, 'utf8')).toBe(changed);
    },
  );

  it('validates edited/healed on-disk code rather than stale original output on running resume', async () => {
    const context = stored('running');
    await createGeneratedTestPreparer({ cwd, version: '0.5.3' })(context);
    const file = path.join(cwd, 'tests/login.spec.ts');
    const edited = readFileSync(file, 'utf8')
      .replace("goto('/login')", "goto('/updated')")
      .replace(/\r?\n/gu, '\r\n');
    writeFileSync(file, edited);
    const result = await orchestrator().resumeWorkflow(context.workflow.id);
    expect(result.status).toBe('succeeded');
    expect(adapter.run).toHaveBeenCalledOnce();
    expect(readFileSync(file, 'utf8')).toBe(edited);
    expect(created).toEqual([]);
  });
});

// Defect 16: generated code must not hard-code the capture environment's origin.
describe('base URL in generated code', () => {
  const BASE = 'http://127.0.0.1:8765';

  function withBaseUrl(contents: string) {
    const context = stored('ready_to_run', contents);
    context.workflow.args['baseUrl'] = BASE;
    const reports: Array<{
      diagnostics: Array<{ code: string; severity: string; message: string; file?: string }>;
    }> = [];
    return {
      context: { ...context, onValidation: (r: (typeof reports)[number]) => reports.push(r) },
      reports,
    };
  }

  it('rewrites absolute URLs on the app origin to relative paths, and says so', async () => {
    const absolute = code.replace("goto('/login')", `goto('${BASE}/login')`);
    expect(absolute).toContain(`${BASE}/login`);
    const { context, reports } = withBaseUrl(absolute);
    await createGeneratedTestPreparer({ cwd, version: '0.5.3' })(context as never);

    const published = readFileSync(path.join(cwd, 'tests/login.spec.ts'), 'utf8');
    expect(published).toContain("goto('/login')");
    expect(published).not.toContain(BASE);

    const codes = reports[0]!.diagnostics.map((d) => d.code);
    expect(codes).toContain('qaira.validation.base_url_rewritten');
    // No playwright.config here, so relative navigation needs a baseURL: propose one.
    const proposal = reports[0]!.diagnostics.find(
      (d) => d.code === 'qaira.validation.base_url_unconfigured',
    );
    expect(proposal?.severity).toBe('warning');
    expect(proposal?.message).toContain(`baseURL: process.env.BASE_URL ?? '${BASE}'`);
  });

  it('does not propose a baseURL when playwright.config already sets one', async () => {
    writeFileSync(
      path.join(cwd, 'playwright.config.ts'),
      "export default { use: { baseURL: process.env.BASE_URL ?? 'http://127.0.0.1:8765' } };\n",
    );
    const { context, reports } = withBaseUrl(code);
    await createGeneratedTestPreparer({ cwd, version: '0.5.3' })(context as never);
    const codes = reports[0]!.diagnostics.map((d) => d.code);
    expect(codes).not.toContain('qaira.validation.base_url_unconfigured');
    expect(codes).not.toContain('qaira.validation.base_url_rewritten');
  });
});
