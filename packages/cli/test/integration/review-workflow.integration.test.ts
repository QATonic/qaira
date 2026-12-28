/**
 * Integration: full block-then-review flow (W9-T2).
 *
 * Wires up:
 *   - Real Orchestrator + real skill registry + real Storage + real
 *     AuditLogger + MockLlmClient.
 *   - FULL mode + HIGH risk → design_review gates with action='review'
 *     so the workflow blocks pending human approval.
 *   - runReview's `decideForTests` callback to bypass the Ink TUI.
 *
 * What this proves:
 *   1. A FULL+HIGH-risk workflow blocks at design_gate with status=blocked.
 *   2. The orchestrator persists workflow.blockedReason for the user-facing
 *      "qaira history" detail.
 *   3. `qaira review --decide=approve` resolves the gate, resumes the
 *      workflow, and walks it to `completed`.
 *   4. `--decide=reject` resolves the gate as rejected and the workflow
 *      stays terminated (post-rejection workflow status remains 'blocked'
 *      in v0.1; the next FSM re-entry would surface gate.rejected as the
 *      OrchestratorError → terminal failed).
 *   5. The audit chain stays valid across block + review + resume.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AuditLogger,
  GatesRepository,
  ReviewRecordsRepository,
  Storage,
  verifyReviewRecords,
  WorkflowsRepository,
} from '@qaira/runtime';
import {
  MockLlmClient,
  generatedWriteResponse,
  installPlaywrightTypeFixture,
} from '@qaira/runtime/test-helpers';
import { DesignWebOutput, RequirementsIntakeOutput } from '@qaira/shared';
import { runInit } from '../../src/commands/init.js';
import { runReview } from '../../src/commands/review.js';
import { runTest } from '../../src/commands/test.js';
import { ExitCode } from '../../src/exit-codes.js';

let tmpDir: string;
let storage: Storage;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-review-int-'));
  installPlaywrightTypeFixture(tmpDir);
  runInit({ cwd: tmpDir, nonInteractive: true, force: true });
  storage = Storage.open(path.join(tmpDir, '.qaira', 'workflows.db'), { skipMigrations: true });
});

afterEach(() => {
  storage.close();
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function quietStdout(): () => void {
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  return () => spy.mockRestore();
}

/**
 * Mock LLM that drives intake → risk (HIGH) → design.web → write.web
 * — but the design_review gate in FULL mode + HIGH risk produces
 * action='review' so the workflow blocks BEFORE design_gate
 * transitions to writing. write.web's response is queued anyway so
 * the resume path can consume it.
 */
function highRiskFullModeLlm(): MockLlmClient {
  const llm = new MockLlmClient();
  // intake — schema-driven shape is fine for the gate's risk lookup.
  llm.enqueue({ fromSchema: RequirementsIntakeOutput });
  // risk — explicitly HIGH so the gate matrix evaluates to review.
  llm.enqueue({
    toolCalls: [
      {
        id: 't_risk',
        name: 'submit',
        input: {
          perRequirement: [
            {
              requirementId: 'R1',
              level: 'HIGH',
              factors: ['auth_or_authz'],
              rationale: 'auth boundary',
            },
          ],
          overallLevel: 'HIGH',
          overallRationale: 'high-risk feature',
          selfReportedConfidence: 0.7,
        },
      },
    ],
  });
  // design.web — schema-driven; selfReportedConfidence in the
  // generator is non-deterministic but lands in the MEDIUM bucket
  // most of the time, which keeps the gate matrix at 'review' for
  // FULL+HIGH (we explicitly tested every cell of that bucket).
  llm.enqueue({ fromSchema: DesignWebOutput });
  // write.web — only consumed if the workflow resumes past the gate.
  llm.enqueue(generatedWriteResponse());
  return llm;
}

describe('integration: FULL mode + HIGH risk blocks at design_gate', () => {
  it('runTest leaves the workflow in status=blocked with blockedReason naming the gate', async () => {
    const restore = quietStdout();
    try {
      const result = await runTest({
        cwd: tmpDir,
        description: 'auth flow with credentials',
        mode: 'FULL',
        llm: highRiskFullModeLlm(),
        storage,
      });
      // Workflow should NOT be SUCCESS — it should block.
      expect(result.exitCode).toBe(ExitCode.GATE_BLOCKED);
      expect(result.workflowId).toBeDefined();

      // Direct DB check: the workflow row's status is 'blocked'.
      const wfRepo = new WorkflowsRepository(storage.db);
      const wf = wfRepo.findById(result.workflowId!);
      expect(wf?.status).toBe('blocked');
      expect(wf?.blockedReason).toMatch(/^gate_pending:design_review:/);

      // The gates table has exactly one pending design_review row.
      const gatesRepo = new GatesRepository(storage.db);
      const pending = gatesRepo.listPending(result.workflowId!);
      expect(pending.length).toBe(1);
      expect(pending[0]?.gateType).toBe('design_review');
      expect(pending[0]?.requiredAction).toMatch(/review|deep_review/);

      // No write.web artifact yet — the FSM stopped at design_gate.
      const events = (
        storage.db
          .prepare('SELECT skill_id FROM audit_log WHERE workflow_id = ? AND skill_id IS NOT NULL')
          .all(result.workflowId!) as Array<{ skill_id: string }>
      ).map((r) => r.skill_id);
      expect(events).not.toContain('write.web');
    } finally {
      restore();
    }
  });

  it('--yes auto-approves the HIGH-risk gates and completes (no dead-end at exit 2)', async () => {
    const restore = quietStdout();
    try {
      // Same FULL + HIGH fixture that blocks above — but with yes:true,
      // both gates auto-approve so the workflow runs to completion.
      const result = await runTest({
        cwd: tmpDir,
        description: 'auth flow with credentials',
        mode: 'FULL',
        yes: true,
        llm: highRiskFullModeLlm(),
        storage,
      });

      // No dead-end: succeeds instead of GATE_BLOCKED.
      expect(result.exitCode).toBe(ExitCode.SUCCESS);

      const wf = new WorkflowsRepository(storage.db).findById(result.workflowId!);
      expect(wf?.status).toBe('succeeded');

      // write.web DID run (the FSM passed both gates).
      const skills = (
        storage.db
          .prepare('SELECT skill_id FROM audit_log WHERE workflow_id = ? AND skill_id IS NOT NULL')
          .all(result.workflowId!) as Array<{ skill_id: string }>
      ).map((r) => r.skill_id);
      expect(skills).toContain('write.web');

      // No pending gates left.
      const gatesRepo = new GatesRepository(storage.db);
      expect(gatesRepo.listPending(result.workflowId!).length).toBe(0);
    } finally {
      restore();
    }
  });
});

// OpenAI live run (Q9): after approving the design gate, write.web ran with no
// visible progress, so its grounding warnings were never shown.
describe('integration: qaira review approve shows the resumed work', () => {
  it('prints the writing step it resumed', async () => {
    const restore = quietStdout();
    let t: Awaited<ReturnType<typeof runTest>>;
    try {
      t = await runTest({
        cwd: tmpDir,
        description: 'auth flow with credentials',
        mode: 'FULL',
        llm: highRiskFullModeLlm(),
        storage,
      });
    } finally {
      restore();
    }
    expect(t.exitCode).toBe(ExitCode.GATE_BLOCKED);
    const printed: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
      printed.push(String(c));
      return true;
    });
    try {
      const llm = new MockLlmClient();
      llm.enqueue(generatedWriteResponse());
      await runReview({ cwd: tmpDir, storage, decideForTests: () => 'approve', llm });
    } finally {
      spy.mockRestore();
    }
    expect(printed.join('')).toMatch(/▸ write\.web/);
  });
});

describe('integration: qaira review approve → workflow resumes to completed', () => {
  it('approves the pending gate(s), resumes the workflow, and reaches completed', async () => {
    const restore = quietStdout();
    try {
      // Step 1: kick off a FULL+HIGH workflow. design_gate blocks first.
      const t = await runTest({
        cwd: tmpDir,
        description: 'auth flow with credentials',
        mode: 'FULL',
        llm: highRiskFullModeLlm(),
        storage,
      });
      expect(t.exitCode).toBe(ExitCode.GATE_BLOCKED);
      const workflowId = t.workflowId!;

      // Step 2: approve the first gate. After resume, write.web runs
      // and the workflow blocks AGAIN at writing_gate (FULL+HIGH →
      // review on both gates per Architecture §9.3). Each runReview
      // call processes the pending snapshot at the moment it starts —
      // a v0.1 limitation we surface to the user; a v0.5 follow-up
      // can loop until the queue drains.
      const resumeLlmA = new MockLlmClient();
      const reviewedWrite = generatedWriteResponse();
      (
        reviewedWrite.toolCalls![0]!.input as { selfReportedConfidence: number }
      ).selfReportedConfidence = 0.7;
      resumeLlmA.enqueue(reviewedWrite);
      const r1 = await runReview({
        cwd: tmpDir,
        storage,
        decideForTests: () => 'approve',
        llm: resumeLlmA,
        quiet: true,
      });
      expect(r1.exitCode).toBe(ExitCode.SUCCESS);
      expect(r1.approvedAny).toBe(true);
      expect(r1.resumedWorkflows).toContain(workflowId);

      // After the first resume the workflow is blocked at writing_gate.
      const gatesRepo = new GatesRepository(storage.db);
      expect(gatesRepo.listPending(workflowId).length).toBe(1);
      expect(gatesRepo.listPending(workflowId)[0]?.gateType).toBe('writing_review');

      // Step 3: approve the writing gate. resumeWorkflow drives the
      // FSM through writing_gate → ready_to_run → completed. No more
      // LLM calls needed (write.web already ran).
      const r2 = await runReview({
        cwd: tmpDir,
        storage,
        decideForTests: () => 'approve',
        llm: new MockLlmClient(),
        quiet: true,
      });
      expect(r2.exitCode).toBe(ExitCode.SUCCESS);

      // Step 4: confirm the workflow reached completed/succeeded.
      const wf = new WorkflowsRepository(storage.db).findById(workflowId);
      expect(wf?.status).toBe('succeeded');
      expect(wf?.state).toBe('completed');
    } finally {
      restore();
    }
  });

  it('returns a failure when approved generation does not pass compilation', async () => {
    const restore = quietStdout();
    try {
      const initial = await runTest({
        cwd: tmpDir,
        description: 'auth flow',
        mode: 'FULL',
        llm: highRiskFullModeLlm(),
        storage,
      });
      expect(initial.exitCode).toBe(ExitCode.GATE_BLOCKED);
      const invalid = generatedWriteResponse();
      const input = invalid.toolCalls![0]!.input as { files: { contents: string }[] };
      input.files[0]!.contents += '\nconst invalid: string = 42;';
      const llm = new MockLlmClient();
      llm.enqueue(invalid);
      // The writer's one repair attempt (live test H2) is still invalid.
      llm.enqueue(invalid);
      const result = await runReview({
        cwd: tmpDir,
        workflowId: initial.workflowId!,
        storage,
        decideForTests: () => 'approve',
        llm,
        quiet: true,
      });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.generation.validation_failed');
      expect(new WorkflowsRepository(storage.db).findById(initial.workflowId!)?.status).toBe(
        'failed',
      );
      expect(new AuditLogger(storage.db).verifyChain().valid).toBe(true);
    } finally {
      restore();
    }
  });
});

describe('integration: qaira review reject → workflow stays blocked', () => {
  it('rejects the pending gate; gates row resolves but workflow status does not auto-fail', async () => {
    const restore = quietStdout();
    try {
      const t = await runTest({
        cwd: tmpDir,
        description: 'auth flow with credentials',
        mode: 'FULL',
        llm: highRiskFullModeLlm(),
        storage,
      });
      expect(t.exitCode).toBe(ExitCode.GATE_BLOCKED);

      const r = await runReview({
        cwd: tmpDir,
        storage,
        decideForTests: () => 'reject',
        // skipResume: rejecting doesn't auto-resume — the workflow
        // stays blocked from the user's perspective until they take
        // action (re-run with edits, or cancel).
        skipResume: true,
        quiet: true,
      });
      expect(r.exitCode).toBe(ExitCode.SUCCESS);
      expect(r.approvedAny).toBe(false);
      expect(r.decisions[0]?.action).toBe('reject');

      const gatesRepo = new GatesRepository(storage.db);
      const pending = gatesRepo.listPending(t.workflowId!);
      expect(pending.length).toBe(0);
      const all = gatesRepo.listAllForWorkflow(t.workflowId!);
      expect(all[0]?.status).toBe('rejected');
      expect(all[0]?.resolvedBy).toBe('human');
    } finally {
      restore();
    }
  });
});

// OpenAI live run (Q7): a rejected workflow stayed "blocked" with no pending
// gate, resuming it exited 5, and the rejection was logged twice.
describe('integration: qaira review reject (resuming) → workflow fails', () => {
  it('marks the workflow failed as a gate rejection, logged once', async () => {
    const restore = quietStdout();
    try {
      const t = await runTest({
        cwd: tmpDir,
        description: 'auth flow with credentials',
        mode: 'FULL',
        llm: highRiskFullModeLlm(),
        storage,
      });
      expect(t.exitCode).toBe(ExitCode.GATE_BLOCKED);

      const r = await runReview({
        cwd: tmpDir,
        storage,
        decideForTests: () => 'reject',
        quiet: true,
      });
      expect(r.exitCode).toBe(ExitCode.SUCCESS);

      const wf = new WorkflowsRepository(storage.db).findById(t.workflowId!);
      expect(wf?.status).toBe('failed');
      expect(wf?.blockedReason ?? '').toMatch(/^qaira\.orchestrator\.gate_rejected:/);
      const rejected = new AuditLogger(storage.db)
        .listEntries({ workflowId: t.workflowId! })
        .filter((e) => e.event === 'gate.rejected');
      expect(rejected).toHaveLength(1);
    } finally {
      restore();
    }
  });
});

describe('integration: runReview — argument validation', () => {
  it('needs a decision source when there is no terminal (OpenAI live run)', async () => {
    const restore = quietStdout();
    const desc = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    try {
      const t = await runTest({
        cwd: tmpDir,
        description: 'auth flow with credentials',
        mode: 'FULL',
        llm: highRiskFullModeLlm(),
        storage,
      });
      expect(t.exitCode).toBe(ExitCode.GATE_BLOCKED);
      const r = await runReview({ cwd: tmpDir, storage, quiet: true });
      expect(r.exitCode).toBe(ExitCode.USER_ERROR);
      expect(r.error?.code).toBe('qaira.review.requires_tty');
    } finally {
      if (desc !== undefined) Object.defineProperty(process.stdin, 'isTTY', desc);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
      restore();
    }
  });

  it('exits 1 for an unknown --workflow (OpenAI live run)', async () => {
    const r = await runReview({ cwd: tmpDir, storage, workflowId: 'NOPE', quiet: true });
    expect(r.exitCode).toBe(ExitCode.USER_ERROR);
    expect(r.error?.code).toBe('qaira.review.workflow_not_found');
  });

  it('errors on uninitialised project', async () => {
    const otherDir = mkdtempSync(path.join(tmpdir(), 'qaira-review-uninit-'));
    try {
      const result = await runReview({ cwd: otherDir });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.review.not_initialized');
    } finally {
      rmSync(otherDir, { recursive: true, force: true });
    }
  });

  it('reports SUCCESS + "Nothing is waiting for review" when none exist', async () => {
    const writes: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
      writes.push(typeof c === 'string' ? c : c.toString('utf-8'));
      return true;
    });
    try {
      const result = await runReview({ cwd: tmpDir, storage });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.decisions).toEqual([]);
      expect(writes.join('')).toContain('Nothing is waiting for review');
    } finally {
      spy.mockRestore();
    }
  });

  it('errors when --non-interactive is set without a test decider', async () => {
    const restore = quietStdout();
    try {
      // Seed a pending gate so non-interactive bail actually triggers.
      const wf = new WorkflowsRepository(storage.db);
      const wfId = '01HMR0BLOCKEDTESTSAMPLEX01';
      wf.create({
        id: wfId,
        command: 'test',
        args: {},
        state: 'design_gate',
        mode: 'FULL',
        status: 'blocked',
        blockedReason: 'gate_pending:design_review:01HMR0GATE0001',
        cost: { tokens: 0, usdCents: 0 },
        createdAt: '2026-05-08T00:00:00Z',
        updatedAt: '2026-05-08T00:00:00Z',
        finishedAt: null,
      });
      const gatesRepo = new GatesRepository(storage.db);
      gatesRepo.create({
        id: '01HMR0GATE0001',
        workflowId: wfId,
        skillId: 'design.web',
        gateType: 'design_review',
        riskLevel: 'HIGH',
        confidence: 0.7,
        requiredAction: 'review',
        status: 'pending',
        payload: {},
        resolvedBy: null,
        resolutionReason: null,
        createdAt: '2026-05-08T00:00:00Z',
        resolvedAt: null,
      });

      const result = await runReview({ cwd: tmpDir, storage, nonInteractive: true });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.review.requires_tty');
    } finally {
      restore();
    }
  });
});

describe('integration: audit chain integrity through block + review', () => {
  it('chain is valid before and after the gate review', async () => {
    const restore = quietStdout();
    try {
      const t = await runTest({
        cwd: tmpDir,
        description: 'auth flow with credentials',
        mode: 'FULL',
        llm: highRiskFullModeLlm(),
        storage,
      });
      expect(t.exitCode).toBe(ExitCode.GATE_BLOCKED);
      expect(new AuditLogger(storage.db).verifyChain().valid).toBe(true);

      // Two-round approve: design_review then writing_review.
      const resumeLlm = new MockLlmClient();
      resumeLlm.enqueue(generatedWriteResponse());
      await runReview({
        cwd: tmpDir,
        storage,
        decideForTests: () => 'approve',
        llm: resumeLlm,
        quiet: true,
      });
      await runReview({
        cwd: tmpDir,
        storage,
        decideForTests: () => 'approve',
        llm: new MockLlmClient(),
        quiet: true,
      });
      expect(new AuditLogger(storage.db).verifyChain().valid).toBe(true);
    } finally {
      restore();
    }
  });
});

// v0.6 unified review records: every gate decision is bound to the exact
// gated output, and a changed output invalidates it.
describe('integration: gate decisions are review records', () => {
  async function blockAtDesign(llm: MockLlmClient): Promise<string> {
    const restore = quietStdout();
    try {
      const t = await runTest({
        cwd: tmpDir,
        description: 'auth flow with credentials',
        mode: 'FULL',
        llm,
        storage,
      });
      expect(t.exitCode).toBe(ExitCode.GATE_BLOCKED);
      return t.workflowId!;
    } finally {
      restore();
    }
  }

  it('lists the gate and records the approval against the gated design', async () => {
    const llm = highRiskFullModeLlm();
    const workflowId = await blockAtDesign(llm);
    const restore = quietStdout();
    try {
      const listed = await runReview({ cwd: tmpDir, storage, list: true });
      expect(listed.queue).toHaveLength(1);
      const entry = listed.queue![0]!;
      expect(entry).toMatchObject({ kind: 'gate', workflowId });
      expect(entry.summary).toMatch(/^Design review: /u);

      const reviewed = await runReview({
        cwd: tmpDir,
        storage,
        llm,
        approve: entry.reviewId,
        reason: 'scenarios cover the risk',
      });
      expect(reviewed.decisions[0]).toMatchObject({
        kind: 'gate',
        action: 'approve',
        reviewId: entry.reviewId,
      });
      const record = new ReviewRecordsRepository(storage.db).findById(entry.reviewId)!;
      expect(record).toMatchObject({
        status: 'approved',
        decidedBy: 'human',
        reason: 'scenarios cover the risk',
        proposalHash: entry.proposalHash,
      });
      expect(record.supersededAt).toBeNull();
      // The resumed workflow got past the design gate on that approval.
      const skills = (
        storage.db
          .prepare('SELECT skill_id FROM audit_log WHERE workflow_id = ? AND skill_id IS NOT NULL')
          .all(workflowId) as Array<{ skill_id: string }>
      ).map((r) => r.skill_id);
      expect(skills).toContain('write.web');
      expect(
        verifyReviewRecords({ storage, auditLogger: new AuditLogger(storage.db) }).problems,
      ).toEqual([]);
    } finally {
      restore();
    }
  });

  it('refuses an approval when the gated design changed after it was listed', async () => {
    const llm = highRiskFullModeLlm();
    const workflowId = await blockAtDesign(llm);
    const restore = quietStdout();
    try {
      const entry = (await runReview({ cwd: tmpDir, storage, list: true })).queue![0]!;
      // A new design output is recorded for the workflow (the proposal changed).
      const audit = new AuditLogger(storage.db);
      const design = storage.db
        .prepare(
          `SELECT payload_json FROM audit_log WHERE workflow_id = ? AND event = 'artifact.created'
           AND payload_json LIKE '%"skillId":"design.web"%' ORDER BY id DESC LIMIT 1`,
        )
        .get(workflowId) as { payload_json: string };
      const payload = JSON.parse(design.payload_json) as Record<string, unknown>;
      audit.append({
        workflowId,
        phase: 'DESIGN',
        skillId: 'design.web',
        event: 'artifact.created',
        payload: { ...payload, output: { ...(payload['output'] as object), reasoning: 'v2' } },
        actor: 'agent',
      });

      const reviewed = await runReview({ cwd: tmpDir, storage, llm, approve: entry.reviewId });
      expect(reviewed.decisions).toEqual([]);
      const gates = new GatesRepository(storage.db);
      expect(gates.listPending(workflowId)).toHaveLength(1);
      const reviews = new ReviewRecordsRepository(storage.db);
      expect(reviews.findById(entry.reviewId)?.supersededAt).not.toBeNull();
      // The queue now holds the new version for review.
      const relisted = (await runReview({ cwd: tmpDir, storage, list: true })).queue!;
      expect(relisted).toHaveLength(1);
      expect(relisted[0]!.reviewId).not.toBe(entry.reviewId);
      expect(relisted[0]!.proposalHash).not.toBe(entry.proposalHash);
    } finally {
      restore();
    }
  });

  it('records --yes approvals', async () => {
    const restore = quietStdout();
    try {
      const result = await runTest({
        cwd: tmpDir,
        description: 'auth flow with credentials',
        mode: 'FULL',
        yes: true,
        llm: highRiskFullModeLlm(),
        storage,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      const decided = new ReviewRecordsRepository(storage.db)
        .listAll()
        .filter((r) => r.workflowId === result.workflowId);
      expect(decided.length).toBeGreaterThanOrEqual(1);
      for (const r of decided) {
        expect(r).toMatchObject({ kind: 'gate', status: 'approved', decidedBy: 'user:--yes' });
      }
    } finally {
      restore();
    }
  });
});
