import type { GateAction, GateType, Mode, RiskLevel } from '@qaira/shared';

/**
 * Confidence buckets per Architecture §9.1. Used by the decision
 * matrix's de-escalation/escalation rule:
 *
 *   HIGH confidence (≥0.85)  → TRUST mode only: may de-escalate one level (review → notify)
 *   MEDIUM confidence (0.6–0.85) → no adjustment
 *   LOW confidence (<0.6) → escalates one level (skip → notify), in every mode
 *
 * The de-escalation never goes below `notify` to keep an audit
 * trail of every gate decision regardless of confidence.
 */
export type ConfidenceBucket = 'HIGH' | 'MEDIUM' | 'LOW';

export function confidenceBucket(c: number): ConfidenceBucket {
  if (c >= 0.85) return 'HIGH';
  if (c >= 0.6) return 'MEDIUM';
  return 'LOW';
}

/**
 * Default policy table per Architecture §9.3. Skills + projects can
 * override per-gate via QairaConfig but the runtime falls back to
 * this when no override is supplied. The tuple shape mirrors §9.3
 * literally so the doc + code stay searchable side-by-side.
 *
 * Read as `DEFAULT_GATE_MATRIX[gateType][mode][riskLevel]`.
 */
export const DEFAULT_GATE_MATRIX: Record<GateType, Record<Mode, Record<RiskLevel, GateAction>>> = {
  design_review: {
    LITE: { LOW: 'skip', MEDIUM: 'skip', HIGH: 'review', CRITICAL: 'review' },
    FULL: { LOW: 'notify', MEDIUM: 'review', HIGH: 'review', CRITICAL: 'deep_review' },
    TRUST: { LOW: 'skip', MEDIUM: 'skip', HIGH: 'skip', CRITICAL: 'review' },
  },
  writing_review: {
    LITE: { LOW: 'skip', MEDIUM: 'skip', HIGH: 'review', CRITICAL: 'review' },
    FULL: { LOW: 'notify', MEDIUM: 'review', HIGH: 'review', CRITICAL: 'deep_review' },
    TRUST: { LOW: 'skip', MEDIUM: 'skip', HIGH: 'skip', CRITICAL: 'review' },
  },
  defect_triage: {
    LITE: { LOW: 'review', MEDIUM: 'review', HIGH: 'review', CRITICAL: 'review' },
    FULL: { LOW: 'review', MEDIUM: 'review', HIGH: 'deep_review', CRITICAL: 'deep_review' },
    TRUST: { LOW: 'skip', MEDIUM: 'review', HIGH: 'review', CRITICAL: 'review' },
  },
  // The remaining gate types are listed in the schema but not yet
  // wired through the orchestrator FSM (W4 healing + W6 visual run
  // their own non-blocking flows). Defaulting to TRUST=skip /
  // FULL=review keeps them safe if used opportunistically.
  execution_review: {
    LITE: { LOW: 'skip', MEDIUM: 'skip', HIGH: 'review', CRITICAL: 'review' },
    FULL: { LOW: 'notify', MEDIUM: 'review', HIGH: 'review', CRITICAL: 'deep_review' },
    TRUST: { LOW: 'skip', MEDIUM: 'skip', HIGH: 'skip', CRITICAL: 'review' },
  },
  healing_review: {
    LITE: { LOW: 'skip', MEDIUM: 'review', HIGH: 'review', CRITICAL: 'review' },
    FULL: { LOW: 'review', MEDIUM: 'review', HIGH: 'deep_review', CRITICAL: 'deep_review' },
    TRUST: { LOW: 'skip', MEDIUM: 'skip', HIGH: 'review', CRITICAL: 'review' },
  },
  visual_review: {
    LITE: { LOW: 'skip', MEDIUM: 'skip', HIGH: 'review', CRITICAL: 'review' },
    FULL: { LOW: 'notify', MEDIUM: 'review', HIGH: 'review', CRITICAL: 'deep_review' },
    TRUST: { LOW: 'skip', MEDIUM: 'skip', HIGH: 'skip', CRITICAL: 'review' },
  },
};

const ESCALATE_ORDER: GateAction[] = ['skip', 'notify', 'review', 'deep_review'];

function escalate(action: GateAction, steps: number): GateAction {
  // `auto_approve` is a skill-level override; not part of the matrix.
  // Escalating it is a no-op (the override wins outright).
  if (action === 'auto_approve') return action;
  const idx = ESCALATE_ORDER.indexOf(action);
  if (idx === -1) return action;
  if (steps < 0) {
    // De-escalation only applies when the base action is `review` or
    // higher. The doc's "never below notify" floor is the floor on
    // the RESULT of de-escalating review/deep_review — not a lift on
    // skip/notify, which would broadcast unwanted notifications.
    if (idx < 2) return action;
    const targetDown = Math.max(1, idx + steps);
    return ESCALATE_ORDER[targetDown] ?? action;
  }
  // Escalation: cap at deep_review.
  const targetUp = Math.min(ESCALATE_ORDER.length - 1, idx + steps);
  return ESCALATE_ORDER[targetUp] ?? action;
}

export interface DecideGateArgs {
  gateType: GateType;
  mode: Mode;
  riskLevel: RiskLevel;
  confidence: number;
  /**
   * Optional per-project override. When set, the override matrix
   * replaces the default for this gateType. Partial overrides are
   * merged into the default per-mode.
   */
  policy?: Partial<Record<Mode, Partial<Record<RiskLevel, GateAction>>>>;
}

/**
 * Decide what action a gate of the given type should take. Pure
 * function — depends only on the inputs + the default matrix.
 *
 * Algorithm (Architecture §9.1):
 *   1. CRITICAL risk always reviews (deep_review in FULL).
 *   2. Look up the base action in the matrix.
 *   3. Adjust for confidence: LOW escalates +1; HIGH de-escalates -1
 *      (never below notify) in TRUST mode only. The confidence is the model's
 *      own estimate, and models report 0.85+ almost always, so in LITE and
 *      FULL it may add a review but never remove one the mode promises (V6-04).
 *   4. Apply project override (if any) AFTER the base lookup but
 *      BEFORE the confidence adjustment — overrides express what the
 *      user explicitly wanted, and confidence is still allowed to
 *      bump it.
 */
export function decideGateAction(args: DecideGateArgs): GateAction {
  const matrix = DEFAULT_GATE_MATRIX[args.gateType];
  const baseRow = matrix[args.mode];
  const overrideRow = args.policy?.[args.mode];
  const base: GateAction = overrideRow?.[args.riskLevel] ?? baseRow[args.riskLevel];

  // CRITICAL hard floor — never ship lower than `review` even if
  // confidence is high. The matrix already encodes this for the
  // default policy; the redundant guard catches user overrides
  // that try to skip CRITICAL.
  let action = base;
  if (args.riskLevel === 'CRITICAL') {
    if (action === 'skip' || action === 'notify') action = 'review';
  }

  const bucket = confidenceBucket(args.confidence);
  if (bucket === 'LOW') action = escalate(action, +1);
  if (bucket === 'HIGH' && args.mode === 'TRUST') action = escalate(action, -1);

  // CRITICAL hard floor (post-confidence): a CRITICAL-risk gate can
  // never end up at skip/notify even if HIGH confidence tried to
  // de-escalate it. The first floor catches base; this catches the
  // rare case where a non-CRITICAL base de-escalated past it.
  if (args.riskLevel === 'CRITICAL') {
    if (action === 'skip' || action === 'notify') action = 'review';
  }

  return action;
}
