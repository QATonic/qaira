import {
  type Mode,
  type Phase,
  ulid,
  type Workflow,
  type WorkflowState,
  type WorkflowStatus,
} from '@qaira/shared';
import type { AuditLogger } from '../audit/audit-logger.js';
import { CostTracker, costCapError, DEFAULT_COST_CAP, type CostCap } from '../cost/index.js';
import { PlaywrightSubprocessAdapter } from '../execution/playwright-adapter.js';
import type { DecideGateArgs } from '../gates/decision-matrix.js';
import { capturePageSnapshot } from '../healing/page-capture.js';
import type { McpClient } from '../mcp/client.js';
import type { LlmClientLike } from '../llm/types.js';
import type { ProjectMemory } from '../memory/parse.js';
import { SkillRunner } from '../skills/runner.js';
import type { SkillContext } from '../skills/types.js';
import type { ReviewSigning } from '../review/review-records.js';
import type { Storage } from '../storage/db.js';
import { GatesRepository } from '../storage/repositories/gates.js';
import { TestResultsRepository } from '../storage/repositories/test-results.js';
import { WorkflowsRepository } from '../storage/repositories/workflows.js';
import { OrchestratorError } from './errors.js';
import { STATE_HANDLERS, type SkillRegistry } from './state-handlers/index.js';
import type { CapturePageSnapshotFn, GateStreamDecision } from './state-handlers/types.js';
import { isTerminal, isValidTransition, phaseForState } from './state-machine.js';
import type { CheckGeneratedTests, PrepareGeneratedTests } from '../generation/types.js';
import type { GeneratedTestValidation } from '../validation/types.js';

/**
 * Execution-lease time-to-live. The lease is renewed on every FSM step
 * (steps are short), so this only needs to cover the slowest single step
 * (an LLM call or a Playwright run) plus slack. If a runner crashes, the
 * lease frees automatically after this window so the workflow can be
 * resumed.
 */
const LEASE_TTL_MS = 5 * 60_000; // 5 minutes

/**
 * Defensive event-emit helper. Subscribers throwing must NOT abort the
 * orchestrator's state machine — log to stderr and carry on. The CLI is
 * the most likely subscriber; a render bug shouldn't take a workflow
 * down with it.
 */
function emit(listener: OrchestratorEventListener | undefined, event: OrchestratorEvent): void {
  if (!listener) return;
  try {
    listener(event);
  } catch (err) {
    process.stderr.write(
      `qaira.orchestrator: onEvent listener threw on ${event.kind}: ${(err as Error).message}\n`,
    );
  }
}

export interface OrchestratorDeps {
  /** Defaults to read-only validation; CLI supplies validation plus safe publication. */
  prepareGeneratedTests?: PrepareGeneratedTests;
  /**
   * Validates written tests before the writing gate so the writer gets one
   * repair attempt (live test H2). Defaults to the real validator; tests with
   * stub writer output pass `async () => null` to skip it.
   */
  checkGeneratedTests?: CheckGeneratedTests;
  storage: Storage;
  auditLogger: AuditLogger;
  llm: LlmClientLike;
  /** Pluggable skill registry. Tests pass stubs; production passes the v0.1 skills map from @qaira/skills. */
  skills: SkillRegistry;
  /** Optional override (mostly for tests). Defaults to a fresh SkillRunner. */
  skillRunner?: SkillRunner;
  /**
   * Optional override for the Playwright subprocess adapter. Used by the
   * `running` state handler (W4-T3). Defaults to a fresh
   * PlaywrightSubprocessAdapter built from `storage` + `auditLogger`.
   * Tests inject a stub or a real adapter pinned to a mock
   * subprocess.
   */
  executionAdapter?: PlaywrightSubprocessAdapter;
  /**
   * Per-workflow LLM cost cap (W9-T3). Defaults to
   * DEFAULT_COST_CAP (15 calls / 50¢) per CLAUDE.md hard-rule §7.
   * The orchestrator checks this AFTER every skill completion;
   * exceeding either ceiling transitions the workflow to `failed`
   * with `qaira.workflow.cost_cap_exceeded`. Pass `null` to opt
   * out (used by long-running explore workflows that override
   * limits via config).
   */
  costCap?: CostCap | null;
  /**
   * Gate-engine config (W9-T2). Threaded into HandlerDeps.gateConfig
   * so the design_gate / writing_gate handlers can apply per-project
   * policy + non-interactive auto-resolution rules. Defaults: no
   * policy override, interactive (CI users pass nonInteractive=true).
   */
  gateConfig?: {
    nonInteractive?: boolean;
    autoExpireOnTimeout?: 'abort' | 'auto_approve' | 'auto_reject';
    /** Who approved up front (`--yes`): recorded as an approval, not an expiry. */
    approvedBy?: string;
    policy?: DecideGateArgs['policy'];
    /** Signs up-front gate decisions (`--yes`) when evidence signing is configured. */
    reviewSigning?: ReviewSigning;
  };
  /**
   * Page-capture function for the `healing` state (W5-T1). Threaded
   * into HandlerDeps so the heal handler can snapshot the live page
   * before calling heal.locator. Defaults to the real
   * `capturePageSnapshot` (headless Playwright). Tests inject a stub.
   * When absent AND not defaulted, `healing` completes without healing.
   */
  capturePageSnapshot?: CapturePageSnapshotFn;
  /**
   * MCP client for the `defect_triage` state (W8-T3), used when filing
   * defects to github/jira. Optional — `defect_triage` falls back to
   * the `stdout` target when absent.
   */
  mcpClient?: McpClient;
  /**
   * Optional chaos-testing hook invoked after a state's durable work is recorded but before its
   * transition or blocked-status update. Throwing simulates a process interruption at that exact
   * recovery boundary; production callers normally leave this unset.
   */
  faultInjector?: (checkpoint: OrchestratorFaultCheckpoint) => void;
}

export interface OrchestratorFaultCheckpoint {
  point: 'after_state_handler';
  workflowId: string;
  state: WorkflowState;
  nextState: WorkflowState | null;
  blocked: boolean;
}

/**
 * Streaming-progress event surfaced by the orchestrator — one per
 * meaningful state transition or skill completion. The CLI subscribes
 * to render the per-step glyph line in `qaira test` (✓ ⚙ ✗ ⏸).
 */
export type OrchestratorEvent =
  | { kind: 'generation_validated'; workflowId: string; report: GeneratedTestValidation }
  | {
      kind: 'workflow_started';
      workflowId: string;
      command: string;
      mode: Mode;
    }
  | {
      kind: 'state_changed';
      workflowId: string;
      from: WorkflowState;
      to: WorkflowState;
    }
  | {
      kind: 'skill_completed';
      workflowId: string;
      skillId: string;
      durationMs: number;
      output: unknown;
      /** The runner's adjusted confidence — the value gates use and the audit log records. */
      confidence?: number;
      /** Advisory, non-fatal warnings from the handler (e.g. 0.5 DOM-grounding locator warnings). */
      warnings?: string[];
    }
  | {
      kind: 'gate_evaluated';
      workflowId: string;
      gateType: 'design_review' | 'writing_review';
      /** Real gate outcome: 'pass' let it through, 'blocked' halted for review. */
      decision: GateStreamDecision;
      /** Why: mode, risk, confidence and the resulting action (V6-04). */
      reason?: string;
    }
  | {
      kind: 'workflow_finished';
      workflowId: string;
      finalState: WorkflowState;
      status: WorkflowStatus;
      blockedReason: string | null;
    };

export type OrchestratorEventListener = (event: OrchestratorEvent) => void;

export interface StartWorkflowOptions {
  /** CLI command verb: "test", "fix", "explore", … */
  command: string;
  mode: Mode;
  /** Raw CLI args (description, testType, run, etc.). */
  args: Record<string, unknown>;
  cancelSignal?: AbortSignal;
  qairaMemoryFull?: ProjectMemory;
  /** Streaming progress callback; invoked synchronously from the FSM loop. */
  onEvent?: OrchestratorEventListener;
}

export interface ResumeWorkflowOptions {
  cancelSignal?: AbortSignal;
  /**
   * Arguments that override the stored ones for this run, e.g. `{ run: true }`
   * when `qaira test --workflow <id> --run` resumes a workflow first started
   * without `--run` (OpenAI live run: the flag was dropped).
   */
  argOverrides?: Record<string, unknown>;
  qairaMemoryFull?: ProjectMemory;
  onEvent?: OrchestratorEventListener;
}

export interface WorkflowRunResult {
  workflowId: string;
  /** Final state when runUntilTerminal returned. */
  finalState: WorkflowState;
  status: WorkflowStatus;
  /** Skill outputs collected during this run, keyed by skill id. */
  outputs: Record<string, unknown>;
  /** True iff the run reached one of completed/failed/cancelled. */
  reachedTerminal: boolean;
  /** Reason string when finalState=failed, otherwise null. */
  blockedReason: string | null;
}

/**
 * Workflow orchestrator. Per Architecture §5 + DataSchemas §2.1:
 *
 *   - Each workflow is a row in the `workflows` table with a typed state.
 *   - The orchestrator drives the FSM via a per-state handler table
 *     (see `state-handlers.ts`).
 *   - Every transition writes a `workflow.state_changed` audit entry; the
 *     audit chain is the source of truth for resumption (skill outputs
 *     replay through `artifact.created` events with `payload.output`).
 *   - Resumption: `resumeWorkflow(id)` reads the stored state, rebuilds
 *     `prior` from audit-log artifacts, then continues the FSM from that
 *     state. Terminal-state resumes are no-ops.
 *   - Failures bubble through to a terminal `failed` state with the
 *     reason recorded; cancellation maps to `cancelled`.
 *
 * v0.1 deliberately leaves a few capabilities open (gate engine, MCP,
 * Phase-5 execution states) — they're either stubbed (gates in W3-T5
 * fashion) or throw a clear `state_not_implemented` error pointing at
 * the future ticket.
 */
export class Orchestrator {
  private readonly workflowsRepo: WorkflowsRepository;
  private readonly skillRunner: SkillRunner;
  private readonly executionAdapter: PlaywrightSubprocessAdapter;
  private readonly testResultsRepo: TestResultsRepository;
  private readonly costTracker: CostTracker;
  private readonly costCap: CostCap | null;
  private readonly gatesRepo: GatesRepository;
  private readonly capturePageSnapshot: CapturePageSnapshotFn;

  constructor(private readonly deps: OrchestratorDeps) {
    this.workflowsRepo = new WorkflowsRepository(deps.storage.db);
    this.skillRunner = deps.skillRunner ?? new SkillRunner();
    this.executionAdapter =
      deps.executionAdapter ??
      new PlaywrightSubprocessAdapter({
        storage: deps.storage,
        auditLogger: deps.auditLogger,
      });
    this.testResultsRepo = new TestResultsRepository(deps.storage.db);
    this.costTracker = new CostTracker(deps.storage.db);
    this.gatesRepo = new GatesRepository(deps.storage.db);
    // Per the OrchestratorDeps contract: undefined → defaults; null
    // → opt out entirely. The double-meaning is intentional so tests
    // can disable cost capping without inventing a fake cap.
    this.costCap = deps.costCap === null ? null : (deps.costCap ?? DEFAULT_COST_CAP);
    // The `healing` state needs to snapshot the live page before
    // calling heal.locator. Default to the real headless-Playwright
    // capture; tests inject a stub that returns canned HTML. The
    // adapter signature is narrowed to the {url, cwd} the handler uses.
    this.capturePageSnapshot =
      deps.capturePageSnapshot ??
      ((o) =>
        capturePageSnapshot({
          url: o.url,
          cwd: o.cwd,
          ...(o.timeoutMs !== undefined ? { timeoutMs: o.timeoutMs } : {}),
          ...(o.storageState !== undefined ? { storageState: o.storageState } : {}),
        }));
  }

  /**
   * Create a fresh workflow row + drive the FSM until it reaches a
   * terminal state (or hits a state-not-implemented for Phase-5+).
   */
  async startWorkflow(opts: StartWorkflowOptions): Promise<WorkflowRunResult> {
    const id = ulid();
    const now = new Date().toISOString();
    const workflow: Workflow = {
      id,
      command: opts.command,
      args: opts.args,
      state: 'created',
      mode: opts.mode,
      status: 'running',
      blockedReason: null,
      cost: { tokens: 0, usdCents: 0 },
      createdAt: now,
      updatedAt: now,
      finishedAt: null,
    };
    this.workflowsRepo.create(workflow);

    this.deps.auditLogger.append({
      workflowId: id,
      phase: 'ORCHESTRATION',
      skillId: null,
      event: 'workflow.created',
      payload: {
        command: opts.command,
        mode: opts.mode,
        args: opts.args,
      },
      actor: 'system',
    });

    emit(opts.onEvent, {
      kind: 'workflow_started',
      workflowId: id,
      command: opts.command,
      mode: opts.mode,
    });

    return this.runUntilTerminal(id, {
      ...(opts.cancelSignal !== undefined ? { cancelSignal: opts.cancelSignal } : {}),
      ...(opts.qairaMemoryFull !== undefined ? { qairaMemoryFull: opts.qairaMemoryFull } : {}),
      ...(opts.onEvent !== undefined ? { onEvent: opts.onEvent } : {}),
    });
  }

  /**
   * Create an execute-only workflow that starts directly at the
   * `running` state (skipping requirements/design/write). Used by
   * `qaira run`, which executes pre-existing test files and just
   * needs the run + classify portion of the FSM. Per
   * QAIRA_CLICommands.md §3.
   */
  async runOnly(opts: StartWorkflowOptions): Promise<WorkflowRunResult> {
    const id = ulid();
    const now = new Date().toISOString();
    const workflow: Workflow = {
      id,
      command: opts.command,
      args: opts.args,
      state: 'running',
      mode: opts.mode,
      status: 'running',
      blockedReason: null,
      cost: { tokens: 0, usdCents: 0 },
      createdAt: now,
      updatedAt: now,
      finishedAt: null,
    };
    this.workflowsRepo.create(workflow);

    this.deps.auditLogger.append({
      workflowId: id,
      phase: 'ORCHESTRATION',
      skillId: null,
      event: 'workflow.created',
      payload: {
        command: opts.command,
        mode: opts.mode,
        args: opts.args,
        startedAt: 'running',
      },
      actor: 'system',
    });

    emit(opts.onEvent, {
      kind: 'workflow_started',
      workflowId: id,
      command: opts.command,
      mode: opts.mode,
    });

    return this.runUntilTerminal(id, {
      ...(opts.cancelSignal !== undefined ? { cancelSignal: opts.cancelSignal } : {}),
      ...(opts.qairaMemoryFull !== undefined ? { qairaMemoryFull: opts.qairaMemoryFull } : {}),
      ...(opts.onEvent !== undefined ? { onEvent: opts.onEvent } : {}),
    });
  }

  /**
   * Resume a workflow from its stored state. No-op if the workflow is
   * already terminal (returns the recorded outcome). Otherwise rebuilds
   * `prior` from the audit log's `artifact.created` events and
   * continues the FSM.
   */
  async resumeWorkflow(
    workflowId: string,
    opts: ResumeWorkflowOptions = {},
  ): Promise<WorkflowRunResult> {
    const workflow = this.workflowsRepo.findById(workflowId);
    if (!workflow) {
      throw new OrchestratorError(
        'qaira.orchestrator.not_found',
        `Workflow ${workflowId} not found.`,
        { workflowId },
      );
    }
    if (isTerminal(workflow.state)) {
      // No-op resume: report the stored outcome. Still emit the
      // workflow_finished event so a CLI subscriber gets the same
      // shape it would for a fresh terminal run.
      const prior = this.replayPrior(workflowId);
      emit(opts.onEvent, {
        kind: 'workflow_finished',
        workflowId,
        finalState: workflow.state,
        status: workflow.status,
        blockedReason: workflow.blockedReason,
      });
      return {
        workflowId,
        finalState: workflow.state,
        status: workflow.status,
        outputs: prior,
        reachedTerminal: true,
        blockedReason: workflow.blockedReason,
      };
    }

    // Blocked-resume guard. A workflow blocked at a gate stays at the
    // gate state (non-terminal) with status='blocked'. Re-entering the
    // FSM is only safe once the gate has actually been resolved — which
    // is exactly what `qaira review` does before calling resume. A bare
    // `resumeWorkflow` on a still-pending gate would re-run the gate
    // handler and just re-block (or, with auto-resolution config, take
    // an action the user never authorised). Guard against it: if blocked
    // with no resolved gate for the current gate state, return the
    // blocked result unchanged (idempotent no-op).
    if (workflow.status === 'blocked' && !this.gateForStateResolved(workflowId, workflow.state)) {
      const prior = this.replayPrior(workflowId);
      emit(opts.onEvent, {
        kind: 'workflow_finished',
        workflowId,
        finalState: workflow.state,
        status: workflow.status,
        blockedReason: workflow.blockedReason,
      });
      return {
        workflowId,
        finalState: workflow.state,
        status: workflow.status,
        outputs: prior,
        reachedTerminal: false,
        blockedReason: workflow.blockedReason,
      };
    }

    return this.runUntilTerminal(workflowId, opts);
  }

  /**
   * Has the gate for the given gate-state been resolved (approved /
   * rejected / expired)? Used by the blocked-resume guard. A state
   * that isn't a gate state returns true (nothing to wait on).
   */
  private gateForStateResolved(workflowId: string, state: WorkflowState): boolean {
    const gateType =
      state === 'design_gate'
        ? 'design_review'
        : state === 'writing_gate'
          ? 'writing_review'
          : null;
    if (gateType === null) return true;
    const rows = this.gatesRepo.listAllForWorkflow?.(workflowId) ?? [];
    return rows.some((g) => g.gateType === gateType && g.status !== 'pending');
  }

  /**
   * Validate + apply a state transition. Updates the workflows row,
   * audits `workflow.state_changed` (and the appropriate
   * workflow.completed/failed/cancelled lifecycle event for terminals).
   * Throws OrchestratorError on an invalid edge.
   */
  private transitionTo(
    workflowId: string,
    to: WorkflowState,
    opts: { reason?: string; onEvent?: OrchestratorEventListener } = {},
  ): void {
    const workflow = this.workflowsRepo.findById(workflowId);
    if (!workflow) {
      throw new OrchestratorError(
        'qaira.orchestrator.not_found',
        `Workflow ${workflowId} not found during transition.`,
        { workflowId },
      );
    }
    if (workflow.state === to) return; // idempotent

    if (!isValidTransition(workflow.state, to)) {
      throw new OrchestratorError(
        'qaira.orchestrator.invalid_transition',
        `Invalid transition from "${workflow.state}" to "${to}".`,
        { workflowId, context: { from: workflow.state, to } },
      );
    }

    const updates: Parameters<WorkflowsRepository['update']>[1] = { state: to };
    const now = new Date().toISOString();
    if (to === 'completed') {
      updates.status = 'succeeded';
      updates.finishedAt = now;
    } else if (to === 'failed') {
      updates.status = 'failed';
      updates.finishedAt = now;
      if (opts.reason !== undefined) updates.blockedReason = opts.reason;
    } else if (to === 'cancelled') {
      updates.status = 'cancelled';
      updates.finishedAt = now;
    }
    // Snapshot the rolled-up cost from the audit log onto the
    // `workflows` row whenever we cross into a terminal state, so
    // `qaira history` list-view shows the actual spend instead of $0.00.
    // The audit log remains the source of truth; this is a read-cache.
    if (to === 'completed' || to === 'failed' || to === 'cancelled') {
      const snap = this.costTracker.current(workflowId);
      updates.costUsdCents = snap.usdCents;
      // Roll up input+output(+cache) tokens too so `history --json` reports a
      // real cost.tokens, not 0.
      updates.costTokens = snap.tokens;
    }
    this.workflowsRepo.update(workflowId, updates);

    const phase: Phase = phaseForState(to);
    this.deps.auditLogger.append({
      workflowId,
      phase,
      skillId: null,
      event: 'workflow.state_changed',
      payload: {
        from: workflow.state,
        to,
        ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
      },
      actor: 'system',
    });
    emit(opts.onEvent, {
      kind: 'state_changed',
      workflowId,
      from: workflow.state,
      to,
    });

    if (to === 'completed') {
      this.deps.auditLogger.append({
        workflowId,
        phase: 'ORCHESTRATION',
        skillId: null,
        event: 'workflow.completed',
        payload: {},
        actor: 'system',
      });
    } else if (to === 'failed') {
      this.deps.auditLogger.append({
        workflowId,
        phase: 'ORCHESTRATION',
        skillId: null,
        event: 'workflow.failed',
        payload: { reason: opts.reason ?? 'unknown' },
        actor: 'system',
      });
    } else if (to === 'cancelled') {
      this.deps.auditLogger.append({
        workflowId,
        phase: 'ORCHESTRATION',
        skillId: null,
        event: 'workflow.cancelled',
        payload: {},
        actor: 'system',
      });
    }
  }

  /**
   * Inner driver loop. Reads current state, calls the handler, advances.
   * Records every skill execution in the audit log so resume can rebuild
   * `prior` later.
   */
  private async runUntilTerminal(
    workflowId: string,
    opts: ResumeWorkflowOptions,
  ): Promise<WorkflowRunResult> {
    // Acquire an exclusive execution lease so a second process can't
    // resume / double-run the same workflow and re-execute side effects.
    // The lease is time-bounded (auto-expires if this runner crashes) and
    // renewed on every FSM step. A live lease held elsewhere → refuse.
    const leaseOwner = ulid();
    const now = new Date();
    if (
      !this.workflowsRepo.acquireLease(
        workflowId,
        leaseOwner,
        now.toISOString(),
        new Date(now.getTime() + LEASE_TTL_MS).toISOString(),
      )
    ) {
      // Name the real expiry: a stopped run holds its lease for up to
      // LEASE_TTL_MS, not "a minute" (OpenAI live run).
      const expiresAt = this.workflowsRepo.leaseExpiresAt(workflowId);
      throw new OrchestratorError(
        'qaira.orchestrator.already_running',
        `Workflow ${workflowId} is already being executed by another process. ` +
          `If that process was stopped or crashed, retry after ${expiresAt ?? 'its lease expires'} ` +
          `(the lease expires ${LEASE_TTL_MS / 60_000} minutes after the run's last step).`,
        { workflowId },
      );
    }

    try {
      return await this.runLeasedLoop(workflowId, opts, leaseOwner);
    } finally {
      this.workflowsRepo.releaseLease(workflowId, leaseOwner, new Date().toISOString());
    }
  }

  /** The FSM loop, run under an already-acquired lease (see runUntilTerminal). */
  private async runLeasedLoop(
    workflowId: string,
    opts: ResumeWorkflowOptions,
    leaseOwner: string,
  ): Promise<WorkflowRunResult> {
    const prior: Record<string, unknown> = this.replayPrior(workflowId);

    // Defensive infinite-loop guard. The longest legitimate v0.1 chain is
    // ~12 transitions; cap at 100 to surface state-machine bugs loudly.
    const MAX_STEPS = 100;
    let steps = 0;

    const transitionOpts = (extra: { reason?: string } = {}) => ({
      ...extra,
      ...(opts.onEvent !== undefined ? { onEvent: opts.onEvent } : {}),
    });

    for (;;) {
      // Heartbeat: extend the lease each step so a long but live run keeps
      // its claim, while a crashed run's lease still expires.
      const tick = new Date();
      this.workflowsRepo.renewLease(
        workflowId,
        leaseOwner,
        tick.toISOString(),
        new Date(tick.getTime() + LEASE_TTL_MS).toISOString(),
      );
      steps++;
      if (steps > MAX_STEPS) {
        const reason = `runUntilTerminal exceeded ${MAX_STEPS} steps — likely an FSM cycle bug.`;
        this.transitionTo(workflowId, 'failed', transitionOpts({ reason }));
        return this.buildResultWithEvent(workflowId, prior, opts.onEvent);
      }

      const workflow = this.workflowsRepo.findById(workflowId);
      if (!workflow) {
        throw new OrchestratorError(
          'qaira.orchestrator.not_found',
          `Workflow ${workflowId} disappeared mid-run.`,
          { workflowId },
        );
      }
      if (isTerminal(workflow.state)) {
        return this.buildResultWithEvent(workflowId, prior, opts.onEvent);
      }

      // Cancellation check — caller-aborted signals trump in-flight work.
      if (opts.cancelSignal?.aborted) {
        this.transitionTo(workflowId, 'cancelled', transitionOpts());
        return this.buildResultWithEvent(workflowId, prior, opts.onEvent);
      }

      const skillCtx: SkillContext = {
        workflowId,
        projectMemory: '',
        prior,
        auditLogger: this.deps.auditLogger,
        llm: this.deps.llm,
        ...(opts.cancelSignal !== undefined ? { cancelSignal: opts.cancelSignal } : {}),
        ...(opts.qairaMemoryFull !== undefined ? { qairaMemoryFull: opts.qairaMemoryFull } : {}),
      };
      // Enforce the cap before every model call — retries and per-test
      // classify / defect loops included — not only between skills (live
      // test H5: 30 calls ran against a cap of 20).
      const costCap = this.costCap;
      if (costCap !== null) {
        skillCtx.beforeModelCall = () => {
          const breach = this.costTracker.wouldExceed(workflowId, costCap, 0);
          if (breach === null) return;
          const snap = this.costTracker.current(workflowId);
          this.deps.auditLogger.append({
            workflowId,
            phase: phaseForState(workflow.state),
            skillId: null,
            event: 'workflow.cost_cap_exceeded',
            payload: { kind: 'per_call', breach, ...snap, cap: costCap },
            actor: 'system',
          });
          const scope = workflow.args['scope'];
          throw costCapError(
            workflowId,
            breach,
            snap,
            costCap,
            undefined,
            typeof scope === 'string' ? { scope } : {},
          );
        };
      }

      const handler = STATE_HANDLERS[workflow.state];
      const skillStart = Date.now();
      const events =
        opts.onEvent !== undefined
          ? {
              emitGenerationValidated: (wfId: string, report: GeneratedTestValidation): void => {
                emit(opts.onEvent, { kind: 'generation_validated', workflowId: wfId, report });
              },
              emitGateEvaluated: (
                wfId: string,
                gateType: 'design_review' | 'writing_review',
                decision: GateStreamDecision,
                reason?: string,
              ): void => {
                emit(opts.onEvent, {
                  kind: 'gate_evaluated',
                  workflowId: wfId,
                  gateType,
                  decision,
                  ...(reason !== undefined ? { reason } : {}),
                });
              },
            }
          : undefined;
      let result;
      try {
        result = await handler({
          workflow,
          skills: this.deps.skills,
          skillRunner: this.skillRunner,
          skillCtx,
          prior,
          args: { ...workflow.args, ...(opts.argOverrides ?? {}) },
          auditLogger: this.deps.auditLogger,
          ...(this.deps.prepareGeneratedTests
            ? { prepareGeneratedTests: this.deps.prepareGeneratedTests }
            : {}),
          ...(this.deps.checkGeneratedTests
            ? { checkGeneratedTests: this.deps.checkGeneratedTests }
            : {}),
          executionAdapter: this.executionAdapter,
          testResultsRepo: this.testResultsRepo,
          gatesRepo: this.gatesRepo,
          // Storage handle for the classifying state's xray diff lookup (v0.4).
          storage: this.deps.storage,
          // F3 pre-flight: hand the cost tracker + cap to runSkill so
          // it can abort before launching a skill that would tip the
          // cap. costCap=null (opt-out) is propagated as-is.
          costTracker: this.costTracker,
          costCap: this.costCap,
          ...(this.deps.gateConfig !== undefined ? { gateConfig: this.deps.gateConfig } : {}),
          // healing / defect_triage seams (W5-T1 / W8-T3).
          capturePageSnapshot: this.capturePageSnapshot,
          ...(this.deps.mcpClient !== undefined ? { mcpClient: this.deps.mcpClient } : {}),
          ...(events !== undefined ? { events } : {}),
        });
      } catch (err) {
        const message = (err as Error).message ?? String(err);
        this.transitionTo(
          workflowId,
          opts.cancelSignal?.aborted ? 'cancelled' : 'failed',
          transitionOpts({ reason: message }),
        );
        return this.buildResultWithEvent(workflowId, prior, opts.onEvent);
      }

      // Persist any skill output so resume can rebuild prior.
      if (result.skillExecution) {
        prior[result.skillExecution.skillId] = result.skillExecution.output;
        if (result.skillExecution.persisted !== true) {
          this.deps.auditLogger.append({
            workflowId,
            phase: phaseForState(workflow.state),
            skillId: result.skillExecution.skillId,
            event: 'artifact.created',
            payload: {
              kind: 'skill_output',
              skillId: result.skillExecution.skillId,
              output: result.skillExecution.output as Record<string, unknown>,
            },
            actor: 'system',
          });
        }
        emit(opts.onEvent, {
          kind: 'skill_completed',
          workflowId,
          skillId: result.skillExecution.skillId,
          durationMs: Date.now() - skillStart,
          output: result.skillExecution.output,
          ...(typeof result.skillExecution.confidence === 'number'
            ? { confidence: result.skillExecution.confidence }
            : {}),
          ...(result.warnings !== undefined && result.warnings.length > 0
            ? { warnings: result.warnings }
            : {}),
        });
      }

      // W9-T3 — Cost cap enforcement. Read cumulative LLM cost from
      // the audit log (which the SkillRunner just appended to via
      // `model.called`) and abort the workflow if either ceiling
      // tripped. Doing this AFTER the skill audit means the run-row
      // gets the offending call's audit entry recorded — useful for
      // post-mortems even when the workflow is forced to fail.
      if (this.costCap !== null) {
        try {
          this.costTracker.enforce(workflowId, this.costCap);
        } catch (err) {
          const message = (err as Error).message ?? String(err);
          // Audit a dedicated event so `qaira history --workflow <id>`
          // explains why the workflow failed.
          this.deps.auditLogger.append({
            workflowId,
            phase: phaseForState(workflow.state),
            skillId: null,
            event: 'workflow.cost_cap_exceeded',
            payload: {
              ...this.costTracker.current(workflowId),
              cap: this.costCap,
            },
            actor: 'system',
          });
          this.transitionTo(workflowId, 'failed', transitionOpts({ reason: message }));
          return this.buildResultWithEvent(workflowId, prior, opts.onEvent);
        }
      }

      this.deps.faultInjector?.({
        point: 'after_state_handler',
        workflowId,
        state: workflow.state,
        nextState: result.nextState,
        blocked: result.blocked !== undefined,
      });

      // W9-T2 gate-block handling: a handler returning `blocked`
      // halts the FSM at the current state, marks the workflow
      // status='blocked', and records the reason. The user resumes
      // via `qaira review` after approving/rejecting the gate.
      if (result.blocked) {
        this.workflowsRepo.update(workflowId, {
          status: 'blocked',
          blockedReason: result.blocked.reason,
        });
        emit(opts.onEvent, {
          kind: 'workflow_finished',
          workflowId,
          finalState: workflow.state,
          status: 'blocked',
          blockedReason: result.blocked.reason,
        });
        return {
          workflowId,
          finalState: workflow.state,
          status: 'blocked',
          outputs: prior,
          reachedTerminal: false,
          blockedReason: result.blocked.reason,
        };
      }

      if (result.nextState === null) {
        // Handler reports the workflow is done (we're in a terminal
        // state). Buildable directly.
        return this.buildResultWithEvent(workflowId, prior, opts.onEvent);
      }

      this.transitionTo(workflowId, result.nextState, transitionOpts());
    }
  }

  /**
   * Walk the audit log for `artifact.created` events of kind
   * "skill_output" and rebuild the prior-outputs map. Used on
   * resumeWorkflow and at the start of every runUntilTerminal so a
   * partially-run workflow continues with the right prior state.
   */
  private replayPrior(workflowId: string): Record<string, unknown> {
    const rows = this.deps.storage.db
      .prepare(
        `SELECT payload_json FROM audit_log
         WHERE workflow_id = ? AND event = 'artifact.created'
         ORDER BY id`,
      )
      .all(workflowId) as Array<{ payload_json: string }>;

    const prior: Record<string, unknown> = {};
    for (const row of rows) {
      const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      if (payload['kind'] === 'skill_output' && typeof payload['skillId'] === 'string') {
        prior[payload['skillId']] = payload['output'];
      }
    }
    return prior;
  }

  /**
   * Build the result and emit the workflow_finished event. Used at every
   * exit point of `runUntilTerminal`. Emitting from one place keeps the
   * subscriber contract simple (exactly one terminal event per
   * start/resume call).
   */
  private buildResultWithEvent(
    workflowId: string,
    prior: Record<string, unknown>,
    onEvent: OrchestratorEventListener | undefined,
  ): WorkflowRunResult {
    const result = this.buildResult(workflowId, prior);
    emit(onEvent, {
      kind: 'workflow_finished',
      workflowId: result.workflowId,
      finalState: result.finalState,
      status: result.status,
      blockedReason: result.blockedReason,
    });
    return result;
  }

  private buildResult(workflowId: string, prior: Record<string, unknown>): WorkflowRunResult {
    const wf = this.workflowsRepo.findById(workflowId);
    if (!wf) {
      throw new OrchestratorError(
        'qaira.orchestrator.not_found',
        `Workflow ${workflowId} not found while building result.`,
        { workflowId },
      );
    }
    return {
      workflowId,
      finalState: wf.state,
      status: wf.status,
      outputs: prior,
      reachedTerminal: isTerminal(wf.state),
      blockedReason: wf.blockedReason,
    };
  }
}
