import {
  GateError,
  type GateAction,
  type GateType,
  type Mode,
  type RiskLevel,
  type Phase,
  ulid,
} from '@qaira/shared';
import type { AuditLogger } from '../audit/audit-logger.js';
import { gateProposal, gateSummary } from '../review/proposals.js';
import { decideReview, openReview, type ReviewSigning } from '../review/review-records.js';
import type { Storage } from '../storage/db.js';
import type { GatesRepository } from '../storage/repositories/gates.js';
import { decideGateAction, type DecideGateArgs } from './decision-matrix.js';

export interface EvaluateGateArgs {
  workflowId: string;
  /** Skill that produced the artifact being gated. */
  skillId: string;
  gateType: GateType;
  /** v0.1 maps directly from FSM state to phase; provided so handlers don't recompute. */
  phase: Phase;
  mode: Mode;
  riskLevel: RiskLevel;
  /** Confidence reported by the producing skill. */
  confidence: number;
  /** Free-form payload for the review surface (preview, issues, etc). */
  payload: Record<string, unknown>;
  /** Optional per-project policy override; folds into DEFAULT_GATE_MATRIX. */
  policy?: DecideGateArgs['policy'];
  /** When true, blocking gates auto-resolve via `gates.autoExpireOnTimeout`. */
  nonInteractive?: boolean;
  /** Behavior on auto-resolve: abort | auto_approve | auto_reject. Defaults to abort. */
  autoExpireOnTimeout?: 'abort' | 'auto_approve' | 'auto_reject';
  /** Who approved up front (`--yes`); the gate is then recorded as approved, not expired. */
  approvedBy?: string;
  gatesRepo: GatesRepository;
  auditLogger: AuditLogger;
  /**
   * Storage for the gate's review record (v0.6). When given, the gate opens a
   * record bound to `proposal`, and up-front resolutions are recorded on it.
   */
  storage?: Storage;
  /** The gated skill output: the exact proposal the review is bound to. */
  proposal?: unknown;
  /** Signs up-front decisions (`--yes`) when evidence signing is configured. */
  reviewSigning?: ReviewSigning;
}

/**
 * One of three terminal results from `evaluateGate`. The orchestrator
 * branches on `kind` to either continue, stop with a block, or fail.
 */
export type GateDecision =
  | { kind: 'pass'; action: GateAction; reason: string }
  | { kind: 'block'; gateId: string; action: GateAction; reason: string }
  | { kind: 'reject'; gateId: string; reason: string }
  | { kind: 'fail'; reason: string };

/**
 * Evaluate a gate end-to-end:
 *
 *   1. Look up any existing gate row for (workflowId, gateType). If
 *      one is already approved → `pass` (resume case). If pending →
 *      still blocked. If rejected → `reject`.
 *   2. Otherwise call the decision matrix.
 *      - skip / notify / auto_approve → `pass` (audit gate.passed,
 *        notify also writes a stderr-style note to the audit log).
 *      - review / deep_review →
 *          - non-interactive + autoExpireOnTimeout='auto_approve' →
 *            create + resolve gate row → `pass`
 *          - non-interactive + autoExpireOnTimeout='auto_reject' →
 *            create + resolve gate row → `reject`
 *          - non-interactive + autoExpireOnTimeout='abort' (default)
 *            OR interactive → create pending gate row → `block`.
 *
 * Auditing:
 *   - `gate.evaluated` always (records the matrix decision).
 *   - `gate.passed` on pass, `gate.blocked` on block, `gate.rejected`
 *     on reject, `gate.expired` on timeout-driven auto-resolution.
 */
export function evaluateGate(args: EvaluateGateArgs): GateDecision {
  // Resume short-circuit: a previously created + resolved gate row
  // tells us what already happened. This is what makes `qaira review`
  // → re-running the workflow → continue past the gate work.
  const existingPending = args.gatesRepo
    .listPending(args.workflowId)
    .find((g) => g.gateType === args.gateType);
  if (existingPending !== undefined) {
    return {
      kind: 'block',
      gateId: existingPending.id,
      action: existingPending.requiredAction,
      reason: `gate ${args.gateType} is still pending review (id ${existingPending.id})`,
    };
  }

  // Resolved-gate lookup: the resume case. v0.1 GatesRepository
  // doesn't have a "find resolved by workflow+type" so we walk all
  // gates for the workflow via the same listPending+pendingMatch
  // pattern. For v0.1 we keep this simple by re-reading via id —
  // the caller (orchestrator) is responsible for passing the
  // gate's state at resume time.
  // (The orchestrator's resume path inspects the gates table itself
  // before calling evaluateGate; if a row is already approved we
  // never re-enter this function.)

  const action = decideGateAction({
    gateType: args.gateType,
    mode: args.mode,
    riskLevel: args.riskLevel,
    confidence: args.confidence,
    ...(args.policy !== undefined ? { policy: args.policy } : {}),
  });

  const matrixReason = `mode=${args.mode}, risk=${args.riskLevel}, confidence=${args.confidence.toFixed(2)} → action=${action}`;

  args.auditLogger.append({
    workflowId: args.workflowId,
    phase: args.phase,
    skillId: args.skillId,
    event: 'gate.evaluated',
    payload: {
      gateType: args.gateType,
      mode: args.mode,
      riskLevel: args.riskLevel,
      confidence: args.confidence,
      decision: action,
    },
    actor: 'system',
  });

  // Pass-through actions: skip / notify / auto_approve.
  if (action === 'skip' || action === 'notify' || action === 'auto_approve') {
    args.auditLogger.append({
      workflowId: args.workflowId,
      phase: args.phase,
      skillId: args.skillId,
      event: 'gate.passed',
      payload: { gateType: args.gateType, action, reason: matrixReason },
      actor: 'system',
    });
    return { kind: 'pass', action, reason: matrixReason };
  }

  // review / deep_review — gate must be reviewed.
  const id = ulid();
  const now = new Date().toISOString();
  args.gatesRepo.create({
    id,
    workflowId: args.workflowId,
    skillId: args.skillId,
    gateType: args.gateType,
    riskLevel: args.riskLevel,
    confidence: args.confidence,
    requiredAction: action,
    status: 'pending',
    payload: args.payload,
    resolvedBy: null,
    resolutionReason: null,
    createdAt: now,
    resolvedAt: null,
  });
  const review =
    args.storage !== undefined
      ? openReview({
          storage: args.storage,
          workflowId: args.workflowId,
          kind: 'gate',
          subjectId: id,
          summary: gateSummary(args.gateType, args.payload),
          proposal: gateProposal(args.gateType, args.skillId, args.proposal ?? args.payload),
        })
      : null;
  const recordUpFront = (decision: 'approved' | 'rejected', decidedBy: string): void => {
    if (review === null || args.storage === undefined) return;
    decideReview({
      storage: args.storage,
      auditLogger: args.auditLogger,
      recordId: review.id,
      decision,
      decidedBy,
      actor: decidedBy.startsWith('user:') ? 'human' : 'system',
      reason: decision === 'approved' ? 'approved before review' : 'auto-rejected per gates policy',
      ...(args.reviewSigning !== undefined ? { signing: args.reviewSigning } : {}),
    });
  };

  // Non-interactive resolution path (CI-friendly).
  if (args.nonInteractive === true) {
    const expirePolicy = args.autoExpireOnTimeout ?? 'abort';
    if (expirePolicy === 'auto_approve') {
      // `--yes` is an explicit approval, not a timeout (it was audited as
      // gate.expired, live test).
      const by = args.approvedBy;
      args.gatesRepo.resolve(id, {
        status: 'approved',
        resolvedBy: by !== undefined ? `user:${by}` : 'system:non_interactive',
        resolutionReason:
          by !== undefined
            ? `approved up front with ${by}`
            : 'auto-approved per gates.autoExpireOnTimeout',
      });
      recordUpFront('approved', by !== undefined ? `user:${by}` : 'system:non_interactive');
      args.auditLogger.append({
        workflowId: args.workflowId,
        phase: args.phase,
        skillId: args.skillId,
        event: by !== undefined ? 'gate.approved' : 'gate.expired',
        payload:
          by !== undefined
            ? { gateType: args.gateType, gateId: id, by }
            : { gateType: args.gateType, gateId: id, resolution: 'auto_approve' },
        actor: by !== undefined ? 'human' : 'system',
      });
      return { kind: 'pass', action, reason: 'non-interactive auto_approve' };
    }
    if (expirePolicy === 'auto_reject') {
      args.gatesRepo.resolve(id, {
        status: 'rejected',
        resolvedBy: 'system:non_interactive',
        resolutionReason: 'auto-rejected per gates.autoExpireOnTimeout',
      });
      recordUpFront('rejected', 'system:non_interactive');
      args.auditLogger.append({
        workflowId: args.workflowId,
        phase: args.phase,
        skillId: args.skillId,
        event: 'gate.expired',
        payload: { gateType: args.gateType, gateId: id, resolution: 'auto_reject' },
        actor: 'system',
      });
      return { kind: 'reject', gateId: id, reason: 'non-interactive auto_reject' };
    }
    // 'abort' — falls through to block; the workflow halts and the
    // caller surfaces a clear "gate_pending" failure.
  }

  args.auditLogger.append({
    workflowId: args.workflowId,
    phase: args.phase,
    skillId: args.skillId,
    event: 'gate.blocked',
    payload: { gateType: args.gateType, gateId: id, action, reason: matrixReason },
    actor: 'system',
  });
  return { kind: 'block', gateId: id, action, reason: matrixReason };
}

/**
 * Convert a gate id to a human-readable failure reason string for
 * `workflow.blockedReason`. Stable format so `qaira history` and
 * `qaira review` can match on it. Used by the orchestrator when a
 * blocked gate halts the workflow.
 */
export function blockedReasonFor(gateType: GateType, gateId: string): string {
  return `gate_pending:${gateType}:${gateId}`;
}

/**
 * Throws GateError when a gate is in an unexpected state. Used by
 * the orchestrator at resume time when the gates table contradicts
 * the workflow row (e.g. workflow.status='running' but gate is
 * pending).
 */
export function assertGateState(args: { gateId: string; expected: string; actual: string }): void {
  if (args.expected !== args.actual) {
    throw new GateError({
      code: 'qaira.gate.unexpected_state',
      message: `Gate ${args.gateId} expected status="${args.expected}" but found "${args.actual}".`,
      context: { gateId: args.gateId, expected: args.expected, actual: args.actual },
    });
  }
}
