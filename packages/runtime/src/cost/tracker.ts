import type { SqliteDatabase } from '../storage/sqlite.js';
import { WorkflowError } from '@qaira/shared';

/**
 * Per-workflow cost cap defaults from QAIRA_DataSchemas.md §5
 * (`QairaConfig.llm.maxLlmCallsPerWorkflow`,
 * `QairaConfig.llm.costAlertThresholdUsdCents`). Imported by both
 * the orchestrator (which receives a `costCap` dep) and the cost
 * tracker (which uses them as fall-throughs when none are set).
 */
// Raised from 50¢/15 after real-app e2e: generating a test suite from a real
// OpenAPI spec or a complex site legitimately costs ~$0.70 (the design step
// alone is large), so the old $0.50 cap aborted valid single-feature generation
// before the writing step. $1.00/20 keeps a real runaway-loop guard while fitting
// genuine real-world workloads. Still configurable per workflow.
export const DEFAULT_COST_CAP = {
  maxCalls: 20,
  maxUsdCents: 100,
} as const;

export interface CostCap {
  /** Hard ceiling on the count of `model.called` audit events. */
  maxCalls: number;
  /** Hard ceiling on the cumulative `costUsdCents` across model calls. */
  maxUsdCents: number;
}

export interface CostSnapshot {
  /** Number of `model.called` events recorded for the workflow. */
  calls: number;
  /** Sum of `model_call_json.costUsdCents` across those events. */
  usdCents: number;
  /** Sum of input + output (+ cache) tokens across those events. */
  tokens: number;
}

/**
 * Reads the audit log to compute per-workflow LLM cost on demand.
 *
 * Why audit-log-driven:
 *   - The audit log is already the source of truth for every LLM call
 *     (the SkillRunner appends `model.called` after each call with the
 *     full cost payload). Recomputing from the log avoids needing a
 *     separate `workflows.cost_*` columns to stay in sync.
 *   - Resume + crash-recovery: a workflow that's been interrupted +
 *     resumed has its cost preserved on disk regardless of process
 *     state.
 */
export class CostTracker {
  constructor(private readonly db: SqliteDatabase) {}

  /**
   * Cumulative cost for `workflowId`. Counts only `model.called`
   * events whose `model_call_json` is non-null. Returns
   * `{ calls: 0, usdCents: 0 }` for unknown / never-started workflows.
   *
   * Audit-event chain (don't break):
   *   - Sole emitter of `model.called`: SkillRunner.run() —
   *     packages/runtime/src/skills/runner.ts (search "event:
   *     'model.called'"). Emitted after every successful LLM call
   *     with the cost in `model_call_json.costUsdCents`.
   *   - The audit_log table is append-only at the SQL trigger level
   *     (audit_log_no_update / audit_log_no_delete in 0001_init.sql).
   *     Bypassing requires dropping the triggers, which
   *     AuditLogger.verifyChain() then catches via hash mismatch.
   *   - This means the cost cap is genuinely tamper-evident: a skill
   *     cannot underreport its cost without forging the chain, and
   *     the chain forge gets caught on `qaira history --verify`.
   */
  current(workflowId: string): CostSnapshot {
    const row = this.db
      .prepare(
        `SELECT
           COUNT(*) AS calls,
           COALESCE(SUM(CAST(json_extract(model_call_json, '$.costUsdCents') AS INTEGER)), 0) AS cents,
           COALESCE(SUM(
             COALESCE(CAST(json_extract(model_call_json, '$.inputTokens') AS INTEGER), 0) +
             COALESCE(CAST(json_extract(model_call_json, '$.outputTokens') AS INTEGER), 0) +
             COALESCE(CAST(json_extract(model_call_json, '$.cacheReadTokens') AS INTEGER), 0) +
             COALESCE(CAST(json_extract(model_call_json, '$.cacheWriteTokens') AS INTEGER), 0)
           ), 0) AS tokens
         FROM audit_log
         WHERE workflow_id = ?
           AND event = 'model.called'
           AND model_call_json IS NOT NULL`,
      )
      .get(workflowId) as { calls: number; cents: number; tokens: number };
    return { calls: row.calls, usdCents: row.cents, tokens: row.tokens };
  }

  /**
   * Remaining budget for the workflow. Returns negative numbers when
   * a cap is already breached (the orchestrator's `enforce` is what
   * actually stops the FSM; `headroom` is for callers that need to
   * decide pre-flight whether to start a skill).
   *
   * Used by `runSkill` (F3) to skip launching a skill that we already
   * know would tip the cumulative cost over the cap — saves the
   * minutes a long write.* skill would burn just to be aborted after.
   */
  headroom(
    workflowId: string,
    cap: CostCap = DEFAULT_COST_CAP,
  ): { calls: number; usdCents: number } {
    // Remaining budget — there is no token cap, so headroom is calls + usd only.
    const { calls, usdCents } = this.current(workflowId);
    return {
      calls: cap.maxCalls - calls,
      usdCents: cap.maxUsdCents - usdCents,
    };
  }

  /**
   * F3 pre-flight: would `expectedCents` of additional spend (plus
   * one additional call) tip either cap? Returns null when safe;
   * otherwise returns the breach kind ('calls' | 'usd').
   *
   * The orchestrator uses this BEFORE invoking a skill so a workflow
   * that's clearly going to fail mid-write.api aborts at the cheaper
   * design step instead. The check is conservative: it uses the
   * skill's p50 expected cost (per EXPECTED_COST_BY_SKILL_CENTS),
   * not a worst-case estimate. A skill that runs hotter than its p50
   * still gets caught by `enforce()` post-completion.
   */
  wouldExceed(workflowId: string, cap: CostCap, expectedCents: number): 'calls' | 'usd' | null {
    const { calls, usdCents } = this.current(workflowId);
    if (calls + 1 > cap.maxCalls) return 'calls';
    if (usdCents + expectedCents > cap.maxUsdCents) return 'usd';
    return null;
  }

  /**
   * Throws `WorkflowError(qaira.workflow.cost_cap_exceeded)` if the
   * cumulative cost exceeds either ceiling. The orchestrator's
   * `runUntilTerminal` catches the throw and transitions the
   * workflow to `failed` with `blockedReason` set to the error
   * message. Per CLAUDE.md hard-rule §7, this is what protects
   * against runaway loops in skills.
   *
   * The throw message includes the cap that was hit so the user
   * sees exactly what to adjust in `.qaira/config.yaml` to lift it.
   */
  enforce(workflowId: string, cap: CostCap = DEFAULT_COST_CAP): void {
    const snap = this.current(workflowId);
    if (snap.calls > cap.maxCalls) throw costCapError(workflowId, 'calls', snap, cap);
    if (snap.usdCents > cap.maxUsdCents) throw costCapError(workflowId, 'usd', snap, cap);
  }
}

const COST_CAP_CODE = 'qaira.workflow.cost_cap_exceeded';

/**
 * The error for a workflow stopped by its cost cap. The message starts with
 * the code so the stored failure reason keeps it (the CLI reports that code
 * and exits 1, live test H5), and says which setting raises the cap.
 *
 * @param breach Which ceiling was hit.
 * @param snap Spend so far.
 * @param next When refusing a skill before it starts: its id and p50 cost.
 */
export function costCapError(
  workflowId: string,
  breach: 'calls' | 'usd',
  snap: CostSnapshot,
  cap: CostCap,
  next?: { skillId: string; expectedCents: number },
  opts: { scope?: string } = {},
): WorkflowError {
  const dollars = (cents: number): string => `$${(cents / 100).toFixed(2)}`;
  const reason =
    breach === 'calls'
      ? `Stopped at the LLM call cap: ${snap.calls} of ${cap.maxCalls} calls used` +
        `${next !== undefined ? ` before ${next.skillId}` : ''}. Raise llm.maxLlmCallsPerWorkflow in .qaira/config.yaml`
      : `Stopped at the cost cap: ${dollars(snap.usdCents)} of ${dollars(cap.maxUsdCents)} spent` +
        `${next !== undefined ? `; ${next.skillId} (~${dollars(next.expectedCents)}) would pass it` : ''}. Raise llm.costAlertThresholdUsdCents in .qaira/config.yaml`;
  // A stopped workflow is final: it can't be resumed, only run again
  // (OpenAI live run). Don't suggest a scope the run already used.
  const cheaper =
    opts.scope === 'minimal' ? '' : ', or use `--scope minimal` for a cheaper workflow';
  return new WorkflowError({
    code: COST_CAP_CODE,
    message: `${COST_CAP_CODE}: ${reason} and run the command again${cheaper}.`,
    workflowId,
    context: { breach, ...snap, cap, ...(next !== undefined ? next : {}) },
  });
}

/**
 * A `beforeModelCall` hook enforcing a workflow's cost cap, for commands that
 * run skills outside the orchestrator (a11y, explore, fix, snapshot check),
 * which used to be uncapped (V6-05). Throws the same
 * `qaira.workflow.cost_cap_exceeded` error, after auditing the breach.
 *
 * @param opts.db The workflow database (spend is read from its audit log).
 * @param opts.auditLogger Where the breach is recorded.
 * @param opts.workflowId The command's workflow.
 * @param opts.cap The configured cap (`llm.maxLlmCallsPerWorkflow`, `llm.costAlertThresholdUsdCents`).
 */
export function costCapGuard(opts: {
  db: SqliteDatabase;
  auditLogger: {
    append(entry: {
      workflowId: string;
      phase: 'SPECIALIZED';
      skillId: null;
      event: 'workflow.cost_cap_exceeded';
      payload: Record<string, unknown>;
      actor: 'system';
    }): unknown;
  };
  workflowId: string;
  cap: CostCap;
}): () => void {
  const tracker = new CostTracker(opts.db);
  return () => {
    const breach = tracker.wouldExceed(opts.workflowId, opts.cap, 0);
    if (breach === null) return;
    const snap = tracker.current(opts.workflowId);
    opts.auditLogger.append({
      workflowId: opts.workflowId,
      phase: 'SPECIALIZED',
      skillId: null,
      event: 'workflow.cost_cap_exceeded',
      payload: { kind: 'per_call', breach, ...snap, cap: opts.cap },
      actor: 'system',
    });
    throw costCapError(opts.workflowId, breach, snap, opts.cap);
  };
}
