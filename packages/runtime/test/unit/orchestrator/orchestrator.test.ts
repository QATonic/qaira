import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ulid } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import { Orchestrator } from '../../../src/orchestrator/orchestrator.js';
import { OrchestratorError } from '../../../src/orchestrator/errors.js';
import type { SkillRegistry } from '../../../src/orchestrator/state-handlers/index.js';
import type { Skill } from '../../../src/skills/types.js';
import { Storage } from '../../../src/storage/db.js';
import { MockLlmClient } from '../../../src/test-helpers/mock-llm-client.js';

// ── Stub-skill helpers ─────────────────────────────────────────────────
//
// For W3-T1 we need stub skills the orchestrator can run against the real
// SkillRunner + MockLlmClient. Each stub uses permissive Zod schemas (the
// orchestrator tests don't care about LLM-output shape correctness — only
// the FSM, audit chain, and resume behaviour). The stub's "output" is set
// by enqueueing a `submit` tool call on the MockLlmClient.

function makeStubSkill(
  id: string,
  phase: Skill<unknown, unknown>['phase'],
): Skill<unknown, unknown> {
  return {
    id,
    phase,
    description: `stub for ${id}`,
    modelTier: 2,
    inputSchema: z.unknown() as unknown as Skill<unknown, unknown>['inputSchema'],
    outputSchema: z.record(z.string(), z.unknown()) as unknown as Skill<
      unknown,
      unknown
    >['outputSchema'],
    allowedTools: [],
    systemPrompt: () => 'stub system',
    userPrompt: () => 'stub user',
    confidenceFn: () => 0.9,
  };
}

const STUB_REGISTRY: SkillRegistry = {
  'requirements.intake': makeStubSkill('requirements.intake', 'REQUIREMENTS'),
  'risk.score': makeStubSkill('risk.score', 'REQUIREMENTS'),
  'design.web': makeStubSkill('design.web', 'DESIGN'),
  'design.api': makeStubSkill('design.api', 'DESIGN'),
  'design.visual': makeStubSkill('design.visual', 'DESIGN'),
  'write.web': makeStubSkill('write.web', 'WRITING'),
  'write.api': makeStubSkill('write.api', 'WRITING'),
};

function enqueueSubmit(llm: MockLlmClient, output: Record<string, unknown>): void {
  llm.enqueue({
    toolCalls: [
      { id: `t-${Math.random().toString(36).slice(2, 10)}`, name: 'submit', input: output },
    ],
  });
}

// Five outputs in order: intake, risk, design, write, (gates need no LLM call).
function enqueueHappyPath(llm: MockLlmClient, opts: { testType?: 'web' | 'api' } = {}): void {
  enqueueSubmit(llm, {
    requirements: [{ id: 'r1', text: 'login works' }],
    detectedFeatureName: 'login',
  });
  enqueueSubmit(llm, { score: 'LOW', factors: [] });
  enqueueSubmit(llm, {
    designSpec: { feature: 'login', scenarios: [{ id: 's1', name: 'happy' }] },
  });
  enqueueSubmit(llm, {
    files: [{ kind: 'spec', path: 'tests/login.spec.ts', contents: '// stub' }],
  });
  void opts;
}

// ── Per-test wiring ────────────────────────────────────────────────────

let storage: Storage;
let auditLogger: AuditLogger;
let llm: MockLlmClient;
let orchestrator: Orchestrator;

beforeEach(() => {
  storage = Storage.open(':memory:');
  auditLogger = new AuditLogger(storage.db);
  llm = new MockLlmClient();
  orchestrator = new Orchestrator({
    // FSM-only unit seam; generation integration tests exercise the real preparer.
    prepareGeneratedTests: async () => {},
    checkGeneratedTests: async () => null,
    storage,
    auditLogger,
    llm,
    skills: STUB_REGISTRY,
  });
});

afterEach(() => {
  storage.close();
});

function eventsForWorkflow(workflowId: string): string[] {
  return (
    storage.db
      .prepare('SELECT event FROM audit_log WHERE workflow_id = ? ORDER BY id')
      .all(workflowId) as Array<{ event: string }>
  ).map((r) => r.event);
}

function statePayloads(workflowId: string): Array<{ from: string; to: string }> {
  const rows = storage.db
    .prepare(
      `SELECT payload_json FROM audit_log
       WHERE workflow_id = ? AND event = 'workflow.state_changed'
       ORDER BY id`,
    )
    .all(workflowId) as Array<{ payload_json: string }>;
  return rows.map((r) => JSON.parse(r.payload_json) as { from: string; to: string });
}

// ── Happy path ─────────────────────────────────────────────────────────

describe('Orchestrator — happy path (default: no --run)', () => {
  it('drives created → requirements_intake → … → ready_to_run → completed', async () => {
    enqueueHappyPath(llm);
    const result = await orchestrator.startWorkflow({
      command: 'test',
      mode: 'LITE',
      args: { description: 'login works' },
    });

    expect(result.finalState).toBe('completed');
    expect(result.status).toBe('succeeded');
    expect(result.reachedTerminal).toBe(true);
    expect(result.blockedReason).toBeNull();

    const transitions = statePayloads(result.workflowId).map((t) => `${t.from}->${t.to}`);
    expect(transitions).toEqual([
      'created->requirements_intake',
      'requirements_intake->risk_scoring',
      'risk_scoring->design',
      'design->design_gate',
      'design_gate->writing',
      'writing->writing_gate',
      'writing_gate->ready_to_run',
      'ready_to_run->completed',
    ]);
  });

  it('emits workflow.created at the start and workflow.completed at the end', async () => {
    enqueueHappyPath(llm);
    const result = await orchestrator.startWorkflow({
      command: 'test',
      mode: 'LITE',
      args: { description: 'x' },
    });
    const events = eventsForWorkflow(result.workflowId);
    expect(events[0]).toBe('workflow.created');
    expect(events.at(-1)).toBe('workflow.completed');
  });

  it('populates result.outputs from skill executions (resume bookkeeping)', async () => {
    enqueueHappyPath(llm);
    const result = await orchestrator.startWorkflow({
      command: 'test',
      mode: 'LITE',
      args: { description: 'x' },
    });
    expect(result.outputs['requirements.intake']).toMatchObject({
      detectedFeatureName: 'login',
    });
    expect(result.outputs['risk.score']).toMatchObject({ score: 'LOW' });
    expect(result.outputs['design.web']).toMatchObject({
      designSpec: { feature: 'login' },
    });
    expect(result.outputs['write.web']).toBeDefined();
  });

  it('emits gate.evaluated and gate.passed at design_gate and writing_gate', async () => {
    enqueueHappyPath(llm);
    const result = await orchestrator.startWorkflow({
      command: 'test',
      mode: 'LITE',
      args: { description: 'x' },
    });
    const events = eventsForWorkflow(result.workflowId);
    expect(events.filter((e) => e === 'gate.evaluated')).toHaveLength(2);
    expect(events.filter((e) => e === 'gate.passed')).toHaveLength(2);
  });

  it('writes one artifact.created per skill call', async () => {
    enqueueHappyPath(llm);
    const result = await orchestrator.startWorkflow({
      command: 'test',
      mode: 'LITE',
      args: { description: 'x' },
    });
    const events = eventsForWorkflow(result.workflowId);
    expect(events.filter((e) => e === 'artifact.created')).toHaveLength(4);
  });

  it('honors testType=api by routing to design.api and write.api', async () => {
    // W7-T4 contract: testType=api requires args.apiContext (the
    // CLI's parseOpenApi pre-step populates it). Pass a minimal one
    // here to exercise the design.api / write.api routing without
    // a real OpenAPI spec.
    enqueueHappyPath(llm);
    const result = await orchestrator.startWorkflow({
      command: 'test',
      mode: 'LITE',
      args: {
        description: 'x',
        testType: 'api',
        apiContext: {
          baseUrl: 'https://api.example.com',
          authScheme: 'none',
          endpoints: [{ path: '/health', method: 'GET', authRequired: false, tags: [] }],
        },
      },
    });
    expect(result.finalState).toBe('completed');
    expect(result.outputs['design.api']).toBeDefined();
    expect(result.outputs['write.api']).toBeDefined();
    expect(result.outputs['design.web']).toBeUndefined();
    expect(result.outputs['write.web']).toBeUndefined();
  });

  it('fails fast with api_context_missing when testType=api but no apiContext is in args (W7-T4 contract)', async () => {
    enqueueHappyPath(llm);
    const result = await orchestrator.startWorkflow({
      command: 'test',
      mode: 'LITE',
      args: { description: 'x', testType: 'api' },
    });
    expect(result.finalState).toBe('failed');
    expect(result.blockedReason).toMatch(/apiContext|api_context_missing|--api-spec/);
  });
});

// ── W9-T3: cost cap enforcement ─────────────────────────────────────

describe('Orchestrator — cost cap enforcement (W9-T3)', () => {
  it('aborts the workflow when LLM call count exceeds the cap', async () => {
    // Tight cap: maxCalls=2 means the third skill (design.web) tips
    // the count over and the orchestrator transitions to failed.
    const tightOrchestrator = new Orchestrator({
      // FSM-only unit seam; generation integration tests exercise the real preparer.
      prepareGeneratedTests: async () => {},
      checkGeneratedTests: async () => null,
      storage,
      auditLogger,
      llm,
      skills: STUB_REGISTRY,
      costCap: { maxCalls: 2, maxUsdCents: 10_000 },
    });
    enqueueHappyPath(llm);
    const result = await tightOrchestrator.startWorkflow({
      command: 'test',
      mode: 'LITE',
      args: { description: 'x' },
    });
    expect(result.finalState).toBe('failed');
    // F3 pre-flight catches some breaches earlier than the post-skill
    // `enforce()` did. Either message form is correct — both indicate
    // the same hard rule.
    expect(result.blockedReason).toMatch(
      /cost_cap_exceeded|maximum LLM call cap|Pre-flight cost-cap abort/,
    );
    // The dedicated audit event was written.
    const events = (
      storage.db
        .prepare('SELECT event FROM audit_log WHERE workflow_id = ? ORDER BY id')
        .all(result.workflowId) as Array<{ event: string }>
    ).map((r) => r.event);
    expect(events).toContain('workflow.cost_cap_exceeded');
  });

  it('aborts when cumulative USD cost exceeds the cap', async () => {
    // The MockLlmClient defaults to 100/50 input/output tokens per
    // call; the cost-fn produces ≥1¢/call. maxUsdCents=2 tips after
    // 3 calls (3 × 1¢ = 3¢ > 2¢).
    const tightOrchestrator = new Orchestrator({
      // FSM-only unit seam; generation integration tests exercise the real preparer.
      prepareGeneratedTests: async () => {},
      checkGeneratedTests: async () => null,
      storage,
      auditLogger,
      llm,
      skills: STUB_REGISTRY,
      costCap: { maxCalls: 100, maxUsdCents: 2 },
    });
    enqueueHappyPath(llm);
    const result = await tightOrchestrator.startWorkflow({
      command: 'test',
      mode: 'LITE',
      args: { description: 'x' },
    });
    expect(result.finalState).toBe('failed');
    expect(result.blockedReason).toMatch(
      /cost_cap_exceeded|USD cost cap|Pre-flight cost-cap abort/,
    );
  });

  it('completes normally when costCap=null (opt-out)', async () => {
    const noCapOrchestrator = new Orchestrator({
      // FSM-only unit seam; generation integration tests exercise the real preparer.
      prepareGeneratedTests: async () => {},
      checkGeneratedTests: async () => null,
      storage,
      auditLogger,
      llm,
      skills: STUB_REGISTRY,
      costCap: null,
    });
    enqueueHappyPath(llm);
    const result = await noCapOrchestrator.startWorkflow({
      command: 'test',
      mode: 'LITE',
      args: { description: 'x' },
    });
    expect(result.finalState).toBe('completed');
  });

  it('uses DEFAULT_COST_CAP (15 calls / 50¢) when costCap is unspecified', async () => {
    // Vanilla orchestrator (no costCap dep). Happy path makes 4 LLM
    // calls + each costs ≤1¢ → well under the default cap.
    enqueueHappyPath(llm);
    const result = await orchestrator.startWorkflow({
      command: 'test',
      mode: 'LITE',
      args: { description: 'x' },
    });
    expect(result.finalState).toBe('completed');
  });

  // Regression for the live-API E2E pass: the orchestrator was
  // computing cost (CostTracker.current) for cap enforcement but
  // never writing it back to the `workflows.cost_usd_cents` column,
  // so `qaira history` list-view always showed $0.00 even after
  // real LLM workflows.
  it('writes the rolled-up cost snapshot onto the workflows row at terminal-state transition', async () => {
    enqueueHappyPath(llm);
    const result = await orchestrator.startWorkflow({
      command: 'test',
      mode: 'LITE',
      args: { description: 'x' },
    });
    expect(result.finalState).toBe('completed');
    const row = storage.db
      .prepare('SELECT cost_usd_cents FROM workflows WHERE id = ?')
      .get(result.workflowId) as { cost_usd_cents: number };
    expect(row.cost_usd_cents).toBeGreaterThan(0);
  });

  // F3 pre-flight cost cap (live-E2E observation): the W7 API
  // workflow burned 2 minutes on write.api just to be aborted by
  // the post-skill `enforce()` at $0.69. The pre-flight check
  // catches a skill whose p50 expected cost wouldn't fit in the
  // remaining budget, BEFORE the LLM call fires.
  it('pre-flight aborts a skill whose expected cost would tip the USD cap', async () => {
    // Cap = $0.30. With the MockLlmClient charging ¢1 per call, the
    // post-skill enforce check passes until cumulative actual cost
    // exceeds $0.30, but pre-flight uses p50 (write.web=¢20). After
    // 3 actual calls (~¢3) we still have plenty of actual headroom,
    // but write.web's pre-flight check uses p50 (¢20) which would
    // tip the cap if the existing spend were closer to it. We
    // engineer that by setting maxUsdCents very low.
    const tightOrchestrator = new Orchestrator({
      // FSM-only unit seam; generation integration tests exercise the real preparer.
      prepareGeneratedTests: async () => {},
      checkGeneratedTests: async () => null,
      storage,
      auditLogger,
      llm,
      skills: STUB_REGISTRY,
      // Tight cap: every skill's p50 (≥¢2) + minimal spend tips
      // the pre-flight on the first skill call.
      costCap: { maxCalls: 100, maxUsdCents: 1 },
    });
    enqueueHappyPath(llm);
    const result = await tightOrchestrator.startWorkflow({
      command: 'test',
      mode: 'LITE',
      args: { description: 'x' },
    });
    expect(result.finalState).toBe('failed');
    expect(result.blockedReason).toMatch(/^qaira.workflow.cost_cap_exceeded: .*would pass it/);
    // The audit log shows the preflight kind so `qaira history
    // --workflow <id>` can render the reason.
    const row = storage.db
      .prepare(
        "SELECT payload_json FROM audit_log WHERE workflow_id = ? AND event = 'workflow.cost_cap_exceeded' ORDER BY id DESC LIMIT 1",
      )
      .get(result.workflowId) as { payload_json: string } | undefined;
    expect(row).toBeDefined();
    expect(JSON.parse(row!.payload_json).kind).toBe('preflight');
  });
});

// ── --run flag ─────────────────────────────────────────────────────────

describe('Orchestrator — ready_to_run with --run flag', () => {
  it('advances through running → classifying → completed when all tests pass (W4-T3)', async () => {
    // Inject a stub adapter that simulates a green run with no
    // failures — so classifying short-circuits to completed without
    // any LLM call. The point of this test is the FSM wiring, not
    // the adapter itself (covered in W4-T1's adapter tests).
    enqueueHappyPath(llm);
    const stubAdapter = {
      run: async () => {
        const runId = ulid();
        const runRow = {
          id: runId,
          workflowId: 'wfX',
          testPattern: null,
          status: 'passed' as const,
          passedCount: 2,
          failedCount: 0,
          flakyCount: 0,
          skippedCount: 0,
          durationMs: 100,
          artifactsPath: '/tmp/x',
          startedAt: '2026-05-06T00:00:00Z',
          finishedAt: '2026-05-06T00:00:01Z',
        };
        return { runRow, testResults: [], artifactsPath: '/tmp/x', report: {} };
      },
    };

    const orchWithAdapter = new Orchestrator({
      // FSM-only unit seam; generation integration tests exercise the real preparer.
      prepareGeneratedTests: async () => {},
      checkGeneratedTests: async () => null,
      storage,
      auditLogger,
      llm,
      skills: STUB_REGISTRY,

      executionAdapter: stubAdapter as any,
    });
    const result = await orchWithAdapter.startWorkflow({
      command: 'test',
      mode: 'LITE',
      args: { description: 'x', run: true },
    });
    expect(result.finalState).toBe('completed');
    expect(result.status).toBe('succeeded');

    const transitions = statePayloads(result.workflowId).map((t) => `${t.from}->${t.to}`);
    expect(transitions).toContain('ready_to_run->running');
    expect(transitions).toContain('running->classifying');
    expect(transitions).toContain('classifying->completed');
  });

  it('runs classify.result for each failed test in classifying state', async () => {
    enqueueHappyPath(llm);
    const failedTr = {
      id: '01TEST_FAIL',
      runId: '01RUN',
      testName: 'auth > S2: invalid pw',
      testFile: 'tests/auth.spec.ts',
      status: 'failed' as const,
      durationMs: 1000,
      errorMessage: 'expect(...).toBeVisible() failed',
      classification: null,
    };
    const stubAdapter = {
      run: async () => ({
        runRow: {
          id: '01RUN',
          workflowId: 'wfX',
          testPattern: null,
          status: 'failed' as const,
          passedCount: 0,
          failedCount: 1,
          flakyCount: 0,
          skippedCount: 0,
          durationMs: 1000,
          artifactsPath: '/tmp/x',
          startedAt: '2026-05-06T00:00:00Z',
          finishedAt: '2026-05-06T00:00:01Z',
        },
        testResults: [failedTr],
        artifactsPath: '/tmp/x',
        report: {},
      }),
    };

    // Stub classify.result + defect.create skills. A `create_defect`
    // classification now routes classifying → defect_triage (W8-T3),
    // which runs defect.create and files to stdout (no MCP needed).
    const registry = {
      ...STUB_REGISTRY,
      'classify.result': makeStubSkill('classify.result', 'EXECUTION'),
      'defect.create': makeStubSkill('defect.create', 'SPECIALIZED'),
    };
    enqueueSubmit(llm, {
      classification: {
        category: 'real_failure',
        confidence: 0.9,
        reasoning: 'r',
        suggestedAction: 'create_defect',
        signals: ['s1'],
      },
      selfReportedConfidence: 0.9,
    });
    // defect.create output consumed by defect_triage → fileDefect(stdout).
    enqueueSubmit(llm, {
      defect: { title: 'auth bug', body: 'repro', labels: ['qaira'], severity: 'high' },
      filed: { target: 'stdout', success: true },
      selfReportedConfidence: 0.9,
    });

    // Pre-seed a workflow + runs + test_results row chain so the
    // classifying handler's setClassification() UPDATE has a real
    // row to target. (The stub adapter doesn't touch the DB —
    // a real adapter would have written these.)
    const seedWfId = ulid();
    storage.db
      .prepare(
        `INSERT INTO workflows
          (id, command, args_json, state, mode, status, created_at, updated_at)
         VALUES (?, 'run', '{}', 'running', 'LITE', 'running', ?, ?)`,
      )
      .run(seedWfId, '2026-05-06T00:00:00Z', '2026-05-06T00:00:00Z');
    storage.db
      .prepare(
        `INSERT INTO runs
          (id, workflow_id, test_pattern, status, passed_count, failed_count,
           flaky_count, skipped_count, duration_ms, artifacts_path,
           started_at, finished_at)
         VALUES (?, ?, NULL, 'failed', 0, 1, 0, 0, 1000, '/tmp/x', ?, ?)`,
      )
      .run(failedTr.runId, seedWfId, '2026-05-06T00:00:00Z', '2026-05-06T00:00:01Z');
    storage.db
      .prepare(
        `INSERT INTO test_results
          (id, run_id, test_name, test_file, status, duration_ms, error_message, classification_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        failedTr.id,
        failedTr.runId,
        failedTr.testName,
        failedTr.testFile,
        failedTr.status,
        failedTr.durationMs,
        failedTr.errorMessage,
      );

    const orch = new Orchestrator({
      // FSM-only unit seam; generation integration tests exercise the real preparer.
      prepareGeneratedTests: async () => {},
      checkGeneratedTests: async () => null,
      storage,
      auditLogger,
      llm,
      skills: registry,

      executionAdapter: stubAdapter as any,
    });
    const result = await orch.startWorkflow({
      command: 'test',
      mode: 'LITE',
      args: { description: 'x', run: true },
    });
    expect(result.finalState).toBe('completed');

    // The test_results row should have its classification populated.
    const row = storage.db
      .prepare('SELECT classification_json FROM test_results WHERE id = ?')
      .get(failedTr.id) as { classification_json: string };
    expect(row.classification_json).not.toBeNull();
    const parsed = JSON.parse(row.classification_json) as Record<string, unknown>;
    expect(((parsed['classification'] ?? {}) as Record<string, unknown>)['category']).toBe(
      'real_failure',
    );

    // A `create_defect` classification routes through defect_triage.
    const transitions = statePayloads(result.workflowId).map((t) => `${t.from}->${t.to}`);
    expect(transitions).toContain('classifying->defect_triage');
    expect(transitions).toContain('defect_triage->completed');
  });

  it('resumes partial classification without repeating completed test classifications', async () => {
    const runId = '01PARTIAL_CLASSIFY_RUN';
    const existing = {
      classification: {
        category: 'real_failure',
        confidence: 0.9,
        reasoning: 'already classified before the crash',
        suggestedAction: 'create_defect',
        signals: ['persisted'],
      },
      selfReportedConfidence: 0.9,
    };
    const testResults = [
      {
        id: '01PARTIAL_CLASSIFIED',
        runId,
        testName: 'first failure',
        testFile: 'tests/a.spec.ts',
        status: 'failed' as const,
        durationMs: 100,
        errorMessage: 'first error',
        classification: existing,
      },
      {
        id: '01PARTIAL_UNFINISHED',
        runId,
        testName: 'second failure',
        testFile: 'tests/b.spec.ts',
        status: 'failed' as const,
        durationMs: 200,
        errorMessage: 'second error',
        classification: null,
      },
    ];
    const seedWfId = ulid();
    storage.db
      .prepare(
        `INSERT INTO workflows
          (id, command, args_json, state, mode, status, created_at, updated_at)
         VALUES (?, 'run', '{}', 'running', 'LITE', 'running', ?, ?)`,
      )
      .run(seedWfId, '2026-05-06T00:00:00Z', '2026-05-06T00:00:00Z');
    storage.db
      .prepare(
        `INSERT INTO runs
          (id, workflow_id, test_pattern, status, passed_count, failed_count,
           flaky_count, skipped_count, duration_ms, artifacts_path, started_at, finished_at)
         VALUES (?, ?, NULL, 'failed', 0, 2, 0, 0, 300, '/tmp/x', ?, ?)`,
      )
      .run(runId, seedWfId, '2026-05-06T00:00:00Z', '2026-05-06T00:00:01Z');
    for (const result of testResults) {
      storage.db
        .prepare(
          `INSERT INTO test_results
            (id, run_id, test_name, test_file, status, duration_ms, error_message,
             classification_json)
           VALUES (?, ?, ?, ?, 'failed', ?, ?, ?)`,
        )
        .run(
          result.id,
          runId,
          result.testName,
          result.testFile,
          result.durationMs,
          result.errorMessage,
          result.classification === null ? null : JSON.stringify(result.classification),
        );
    }

    enqueueSubmit(llm, {
      classification: {
        category: 'real_failure',
        confidence: 0.8,
        reasoning: 'newly classified after resume',
        suggestedAction: 'create_defect',
        signals: ['new'],
      },
      selfReportedConfidence: 0.8,
    });
    const adapter = {
      run: async () => ({
        runRow: {
          id: runId,
          workflowId: seedWfId,
          testPattern: null,
          status: 'failed' as const,
          passedCount: 0,
          failedCount: 2,
          flakyCount: 0,
          skippedCount: 0,
          durationMs: 300,
          artifactsPath: '/tmp/x',
          startedAt: '2026-05-06T00:00:00Z',
          finishedAt: '2026-05-06T00:00:01Z',
        },
        testResults,
        artifactsPath: '/tmp/x',
        report: {},
      }),
    };
    const orch = new Orchestrator({
      prepareGeneratedTests: async () => {},
      checkGeneratedTests: async () => null,
      storage,
      auditLogger,
      llm,
      skills: { 'classify.result': makeStubSkill('classify.result', 'EXECUTION') },
      executionAdapter: adapter as any,
    });

    const result = await orch.runOnly({
      command: 'run',
      mode: 'LITE',
      args: { noDefect: true },
    });
    expect(result.finalState).toBe('completed');
    expect(llm.callCount()).toBe(1);
    expect(
      storage.db
        .prepare('SELECT classification_json FROM test_results WHERE id = ?')
        .get('01PARTIAL_CLASSIFIED'),
    ).toEqual({ classification_json: JSON.stringify(existing) });
    const resumedRow = storage.db
      .prepare('SELECT classification_json FROM test_results WHERE id = ?')
      .get('01PARTIAL_UNFINISHED') as { classification_json: string };
    expect(JSON.parse(resumedRow.classification_json)).toMatchObject({
      classification: { reasoning: 'newly classified after resume' },
    });
  });

  it('skips classification when args.noClassify is true', async () => {
    enqueueHappyPath(llm);
    const stubAdapter = {
      run: async () => ({
        runRow: {
          id: '01R',
          workflowId: 'wfX',
          testPattern: null,
          status: 'failed' as const,
          passedCount: 0,
          failedCount: 1,
          flakyCount: 0,
          skippedCount: 0,
          durationMs: 1000,
          artifactsPath: '/tmp/x',
          startedAt: '2026-05-06T00:00:00Z',
          finishedAt: '2026-05-06T00:00:01Z',
        },
        testResults: [
          {
            id: '01T',
            runId: '01R',
            testName: 'x',
            testFile: 'a.spec.ts',
            status: 'failed' as const,
            durationMs: 0,
            errorMessage: 'boom',
            classification: null,
          },
        ],
        artifactsPath: '/tmp/x',
        report: {},
      }),
    };
    const orch = new Orchestrator({
      // FSM-only unit seam; generation integration tests exercise the real preparer.
      prepareGeneratedTests: async () => {},
      checkGeneratedTests: async () => null,
      storage,
      auditLogger,
      llm,
      skills: STUB_REGISTRY,

      executionAdapter: stubAdapter as any,
    });
    const result = await orch.startWorkflow({
      command: 'test',
      mode: 'LITE',
      args: { description: 'x', run: true, noClassify: true },
    });
    expect(result.finalState).toBe('completed');
    // No classify.result skill call → no model.called events with that
    // skill_id (the classify skill isn't even in STUB_REGISTRY here).
  });
});

// ── Resume ─────────────────────────────────────────────────────────────

describe('Orchestrator.resumeWorkflow', () => {
  it('is a no-op for a completed workflow (returns recorded outcome)', async () => {
    enqueueHappyPath(llm);
    const first = await orchestrator.startWorkflow({
      command: 'test',
      mode: 'LITE',
      args: { description: 'x' },
    });
    const eventCountBefore = eventsForWorkflow(first.workflowId).length;

    const second = await orchestrator.resumeWorkflow(first.workflowId);
    expect(second.finalState).toBe('completed');
    expect(second.reachedTerminal).toBe(true);
    expect(second.outputs['requirements.intake']).toBeDefined();

    // No new events should be appended.
    const eventCountAfter = eventsForWorkflow(first.workflowId).length;
    expect(eventCountAfter).toBe(eventCountBefore);
  });

  it('throws not_found when the workflow id does not exist', async () => {
    await expect(orchestrator.resumeWorkflow('01ZZZZZZZZZZZZZZZZZZZZZZZZ')).rejects.toMatchObject({
      code: 'qaira.orchestrator.not_found',
    });
  });

  it('rebuilds prior from audit log and continues from the stored state', async () => {
    // First run: stop early by only enqueueing intake + risk; the third
    // skill call (design.web) will throw "no responses queued" → workflow
    // transitions to failed mid-chain. We then resume to verify prior
    // contains intake + risk outputs even though the workflow is failed.
    enqueueSubmit(llm, {
      requirements: [{ id: 'r1', text: 'x' }],
      detectedFeatureName: 'feat',
    });
    enqueueSubmit(llm, { score: 'LOW' });
    const first = await orchestrator.startWorkflow({
      command: 'test',
      mode: 'LITE',
      args: { description: 'x' },
    });
    expect(first.finalState).toBe('failed');
    expect(first.outputs['requirements.intake']).toBeDefined();
    expect(first.outputs['risk.score']).toBeDefined();

    // Resuming a failed (terminal) workflow is a no-op but rebuilds prior.
    const resumed = await orchestrator.resumeWorkflow(first.workflowId);
    expect(resumed.finalState).toBe('failed');
    expect(resumed.outputs['requirements.intake']).toMatchObject({
      detectedFeatureName: 'feat',
    });
    expect(resumed.outputs['risk.score']).toMatchObject({ score: 'LOW' });
  });

  it('recovers a workflow crashed mid-chain (non-terminal, status=running)', async () => {
    // Simulate a process kill mid-workflow: run far enough to persist
    // intake + risk outputs, then "crash" by resetting the workflow row
    // to a non-terminal state with status='running' (as a real crash
    // would leave it — the FSM step never completed its transition). The
    // audit log still holds the prior skill outputs. Resume must rebuild
    // prior from the log and drive the workflow to a terminal state.
    enqueueHappyPath(llm); // intake, risk, design, write all available

    // First run completes normally so we have a full audit trail.
    const first = await orchestrator.startWorkflow({
      command: 'test',
      mode: 'LITE',
      args: { description: 'x' },
    });
    expect(first.finalState).toBe('completed');

    // Now rewind the persisted state to mimic a crash *after* design ran
    // but *before* the workflow finished: state=writing, status=running,
    // not finished. (The design output is already in the audit log.)
    storage.db
      .prepare(
        `UPDATE workflows SET state = 'writing', status = 'running', finished_at = NULL WHERE id = ?`,
      )
      .run(first.workflowId);

    // Re-queue the write.web response the resumed run will need.
    enqueueSubmit(llm, {
      files: [{ kind: 'spec', path: 'tests/login.spec.ts', contents: '// stub' }],
    });

    const recovered = await orchestrator.resumeWorkflow(first.workflowId);

    // The workflow reached a terminal state again, and prior was rebuilt
    // from the audit log (intake + risk + design all present).
    expect(recovered.reachedTerminal).toBe(true);
    expect(llm.callCount()).toBe(5);
    expect(['completed', 'failed']).toContain(recovered.finalState);
    expect(recovered.outputs['requirements.intake']).toBeDefined();
    expect(recovered.outputs['risk.score']).toBeDefined();
    const designKey = Object.keys(recovered.outputs).find((k) => k.startsWith('design.'));
    expect(designKey).toBeDefined();

    // The audit chain is still valid after the crash + resume.
    expect(auditLogger.verifyChain({ workflowId: first.workflowId }).valid).toBe(true);
  });

  it.each([
    {
      state: 'requirements_intake',
      recoveredSkill: 'requirements.intake',
      durableSkills: ['requirements.intake'],
      queuedOutputs: [
        { score: 'LOW', factors: [] },
        { designSpec: { feature: 'login', scenarios: [] } },
        { files: [{ kind: 'spec', path: 'tests/login.spec.ts', contents: '// stub' }] },
      ],
    },
    {
      state: 'risk_scoring',
      recoveredSkill: 'risk.score',
      durableSkills: ['requirements.intake', 'risk.score'],
      queuedOutputs: [
        { designSpec: { feature: 'login', scenarios: [] } },
        { files: [{ kind: 'spec', path: 'tests/login.spec.ts', contents: '// stub' }] },
      ],
    },
    {
      state: 'design',
      recoveredSkill: 'design.web',
      durableSkills: ['requirements.intake', 'risk.score', 'design.web'],
      queuedOutputs: [
        { files: [{ kind: 'spec', path: 'tests/login.spec.ts', contents: '// stub' }] },
      ],
    },
    {
      state: 'writing',
      recoveredSkill: 'write.web',
      durableSkills: ['requirements.intake', 'risk.score', 'design.web', 'write.web'],
      queuedOutputs: [],
    },
  ] as const)(
    'reuses an unconsumed durable $recoveredSkill output without repeating its model call',
    async ({ state, recoveredSkill, durableSkills, queuedOutputs }) => {
      const outputs: Record<string, Record<string, unknown>> = {
        'requirements.intake': {
          requirements: [{ id: 'r1', text: 'login works' }],
          detectedFeatureName: 'login',
        },
        'risk.score': { score: 'LOW', factors: [] },
        'design.web': { designSpec: { feature: 'login', scenarios: [] } },
        'write.web': {
          files: [{ kind: 'spec', path: 'tests/login.spec.ts', contents: '// durable' }],
        },
      };
      const workflowId = ulid();
      const now = '2026-09-06T00:00:00.000Z';
      storage.db
        .prepare(
          `INSERT INTO workflows
            (id, command, args_json, state, mode, status, created_at, updated_at)
           VALUES (?, 'test', ?, ?, 'LITE', 'running', ?, ?)`,
        )
        .run(workflowId, JSON.stringify({ description: 'x' }), state, now, now);
      auditLogger.append({
        workflowId,
        phase: 'REQUIREMENTS',
        skillId: null,
        event: 'workflow.created',
        payload: { command: 'test', mode: 'LITE' },
        actor: 'system',
        timestamp: now,
      });
      for (const skillId of durableSkills) {
        auditLogger.append({
          workflowId,
          phase: STUB_REGISTRY[skillId]!.phase,
          skillId,
          event: 'artifact.created',
          payload: {
            kind: 'skill_output',
            skillId,
            output: outputs[skillId]!,
            confidence: 0.9,
            durable: true,
          },
          actor: 'system',
        });
      }
      for (const output of queuedOutputs) enqueueSubmit(llm, output);

      const recovered = await orchestrator.resumeWorkflow(workflowId);

      expect(recovered).toMatchObject({ finalState: 'completed', reachedTerminal: true });
      expect(recovered.outputs[recoveredSkill]).toEqual(outputs[recoveredSkill]);
      expect(llm.callCount()).toBe(queuedOutputs.length);
      expect(
        auditLogger
          .listEntries({ workflowId })
          .filter((entry) => entry.event === 'model.called' && entry.skillId === recoveredSkill),
      ).toHaveLength(0);
      expect(auditLogger.verifyChain({ workflowId }).valid).toBe(true);
    },
  );
});

// ── Failure mid-chain ──────────────────────────────────────────────────

describe('Orchestrator — failure handling', () => {
  it('records workflow.failed with reason when a handler throws', async () => {
    // Only one response — the requirements.intake skill succeeds, but
    // risk.score's LLM call has no queued response → throws.
    enqueueSubmit(llm, {
      requirements: [{ id: 'r1', text: 'x' }],
      detectedFeatureName: 'feat',
    });
    const result = await orchestrator.startWorkflow({
      command: 'test',
      mode: 'LITE',
      args: { description: 'x' },
    });
    expect(result.finalState).toBe('failed');
    expect(result.blockedReason).toBeTruthy();

    const events = eventsForWorkflow(result.workflowId);
    expect(events).toContain('workflow.failed');
    // Last orchestrator-level event is workflow.failed.
    const stateChanges = statePayloads(result.workflowId);
    expect(stateChanges.at(-1)?.to).toBe('failed');
    expect(stateChanges.at(-1)?.from).toBe('risk_scoring');
  });

  it('throws skill_not_registered when the registry is missing a skill', async () => {
    // Replace orchestrator with one whose registry omits requirements.intake.
    const slimRegistry: SkillRegistry = {
      'risk.score': STUB_REGISTRY['risk.score']!,
    };
    const orch = new Orchestrator({
      // FSM-only unit seam; generation integration tests exercise the real preparer.
      prepareGeneratedTests: async () => {},
      checkGeneratedTests: async () => null,
      storage,
      auditLogger,
      llm,
      skills: slimRegistry,
    });
    const result = await orch.startWorkflow({
      command: 'test',
      mode: 'LITE',
      args: { description: 'x' },
    });
    expect(result.finalState).toBe('failed');
    expect(result.blockedReason).toMatch(/requirements\.intake/);
  });
});

// ── Cancellation ───────────────────────────────────────────────────────

describe('Orchestrator — cancellation', () => {
  it('transitions to cancelled when the AbortSignal is already aborted', async () => {
    enqueueHappyPath(llm);
    const ac = new AbortController();
    ac.abort();
    const result = await orchestrator.startWorkflow({
      command: 'test',
      mode: 'LITE',
      args: { description: 'x' },
      cancelSignal: ac.signal,
    });
    expect(result.finalState).toBe('cancelled');
    expect(result.status).toBe('cancelled');
    const events = eventsForWorkflow(result.workflowId);
    expect(events).toContain('workflow.cancelled');
  });
});

// ── OrchestratorError shape ────────────────────────────────────────────

describe('OrchestratorError', () => {
  it('carries code, workflowId, and context', () => {
    const err = new OrchestratorError('qaira.orchestrator.invalid_transition', 'bad', {
      workflowId: 'wf1',
      context: { from: 'created', to: 'completed' },
    });
    expect(err.code).toBe('qaira.orchestrator.invalid_transition');
    expect(err.workflowId).toBe('wf1');
    expect(err.context).toMatchObject({ from: 'created' });
    expect(err.name).toBe('OrchestratorError');
    expect(err).toBeInstanceOf(Error);
  });
});
