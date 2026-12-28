/**
 * Type contracts shared by every state handler. Extracted from the
 * monolithic state-handlers.ts (A3 in IMPROVEMENT_PLAN.md) so the
 * handlers themselves stay focused on logic rather than plumbing.
 */
import type { Skill, SkillContext } from '../../skills/types.js';
import type { SkillRunner } from '../../skills/runner.js';
import type { AuditLogger } from '../../audit/audit-logger.js';
import type { CostCap, CostTracker } from '../../cost/index.js';
import type { DecideGateArgs } from '../../gates/decision-matrix.js';
import type { ReviewSigning } from '../../review/review-records.js';
import type { PlaywrightSubprocessAdapter } from '../../execution/playwright-adapter.js';
import type { GatesRepository } from '../../storage/repositories/gates.js';
import type { TestResultsRepository } from '../../storage/repositories/test-results.js';
import type { Storage } from '../../storage/db.js';
import type { PageSnapshot } from '../../healing/page-capture.js';
import type { McpClient } from '../../mcp/client.js';
import type { Workflow, WorkflowState } from '@qaira/shared';
import type { CheckGeneratedTests, PrepareGeneratedTests } from '../../generation/types.js';
import type { GeneratedTestValidation } from '../../validation/types.js';

/**
 * Page-capture seam for the `healing` FSM state. Mirrors the
 * `capturePageSnapshot?` injection point in `qaira fix` (CLI) so unit
 * tests can substitute a stub returning canned HTML instead of
 * spawning a real Playwright subprocess. When omitted, the orchestrator
 * passes the real `capturePageSnapshot` from the healing module.
 */
export type CapturePageSnapshotFn = (opts: {
  url: string;
  cwd: string;
  /** Hard cap on the headless capture (ms). Used by 0.5 DOM grounding to fail fast on an unreachable URL. */
  timeoutMs?: number;
  /** Absolute path of a Playwright storage state to open the page signed in (`testing.groundStorageState`). */
  storageState?: string;
}) => Promise<PageSnapshot | null>;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type SkillRegistry = Record<string, Skill<any, any>>;

/**
 * The real outcome of a gate evaluation, surfaced to the CLI for
 * streaming output. `pass` = the gate let the workflow through (skip /
 * notify / auto-approve / a resolved-approved resume); `blocked` = the
 * workflow halted for human review (`qaira review`).
 */
export type GateStreamDecision = 'pass' | 'blocked' | 'rejected';

/**
 * Optional subscriber for gate evaluations — passed in by the
 * orchestrator so the gate handlers can surface the real gate decision
 * to the CLI for streaming output. Defined here (rather than imported
 * from orchestrator.ts) to avoid an import cycle.
 */
export interface HandlerEventEmitter {
  emitGenerationValidated?(workflowId: string, report: GeneratedTestValidation): void;
  emitGateEvaluated(
    workflowId: string,
    gateType: 'design_review' | 'writing_review',
    decision: GateStreamDecision,
    /** Why the gate decided as it did, e.g. "mode=LITE, risk=LOW, confidence=0.88 → action=skip". */
    reason?: string,
  ): void;
}

export interface HandlerDeps {
  workflow: Workflow;
  skills: SkillRegistry;
  skillRunner: SkillRunner;
  skillCtx: SkillContext;
  /** Outputs of skills that have already run, keyed by skill id. */
  prior: Record<string, unknown>;
  /** Workflow.args (CLI args). Convenience alias for `workflow.args`. */
  args: Record<string, unknown>;
  auditLogger: AuditLogger;
  prepareGeneratedTests?: PrepareGeneratedTests;
  /** Pre-gate validation of written tests (write-repair.ts); defaults to the real validator. */
  checkGeneratedTests?: CheckGeneratedTests;
  /** Optional event-stream subscriber (set by the orchestrator). */
  events?: HandlerEventEmitter;
  /** Subprocess adapter for the `running` state (W4-T3). */
  executionAdapter: PlaywrightSubprocessAdapter;
  /** Repository handle for the `classifying` state (W4-T3). */
  testResultsRepo: TestResultsRepository;
  /**
   * Storage handle — used by `classifying` to look up the xray network diff for
   * a failed test (v0.4). Optional so unit tests that don't exercise xray can
   * omit it; when absent, classification proceeds without a network diff.
   */
  storage?: Storage;
  /** Repository handle for gate persistence (W9-T2). */
  gatesRepo: GatesRepository;
  /**
   * F3 pre-flight cost-cap dependencies. Threaded from the
   * orchestrator so `runSkill` can check whether the next LLM call
   * would tip the cap BEFORE spending 2 minutes on it. Both fields
   * are optional — when omitted (e.g. in unit tests that don't care
   * about cost), the pre-flight is skipped and only the post-skill
   * `enforce()` (in runUntilTerminal) runs.
   */
  costTracker?: CostTracker;
  costCap?: CostCap | null;
  /**
   * Gate-engine config sourced from QairaConfig.gates by the
   * orchestrator. Pass-through to evaluateGate; per-project policy
   * overrides + non-interactive auto-resolution flow through here.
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
   * Page-capture function for the `healing` state. Optional so unit
   * tests can inject a stub; the orchestrator supplies the real
   * `capturePageSnapshot` in production. When absent, `healing`
   * skips the heal attempt and completes gracefully.
   */
  capturePageSnapshot?: CapturePageSnapshotFn;
  /**
   * MCP client for the `defect_triage` state, used when filing a
   * defect to github/jira. Optional — when absent, `defect_triage`
   * falls back to the `stdout` target, which never needs MCP.
   */
  mcpClient?: McpClient;
}

export interface SkillExecution {
  skillId: string;
  output: unknown;
  cost: { inputTokens: number; outputTokens: number; usdCents: number };
  /**
   * The runner's confidenceFn result for this execution (0..1), AFTER any
   * sanity adjustments the skill applies. This is what safety gates (e.g.
   * heal auto-apply) must key off — NOT the raw self-reported confidence
   * inside the skill output, which bypasses the sanity multiplier.
   */
  confidence?: number;
  /** The handler already persisted this output for crash-safe resume bookkeeping. */
  persisted?: boolean;
}

export interface HandlerResult {
  /** `null` means the workflow has reached a terminal state. */
  nextState: WorkflowState | null;
  /** When set, the orchestrator records this output into prior + audit log. */
  skillExecution?: SkillExecution;
  /**
   * Advisory warnings the handler wants surfaced to the user inline (not
   * errors — the workflow proceeds). The orchestrator forwards these on
   * the `skill_completed` event so the CLI can print them. Used by the
   * writing handler for DOM-grounding locator warnings (0.5). Kept off
   * the skill-output schema since they're a runtime concern, not LLM
   * output.
   */
  warnings?: string[];
  /**
   * When set, the orchestrator stops the FSM, sets workflow.status
   * to 'blocked', and records `workflow.blockedReason` to the
   * supplied string. Used by gate handlers to halt for human review
   * (W9-T2).
   */
  blocked?: { reason: string; gateId?: string };
}

export type Handler = (deps: HandlerDeps) => Promise<HandlerResult>;
