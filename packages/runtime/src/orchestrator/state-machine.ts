import type { Phase, WorkflowState } from '@qaira/shared';

/**
 * Allowed transitions per WorkflowState. Mirrors the FSM diagram in
 * `docs/internal/QAIRA_Architecture.md` §5 (post-A1 cross-doc fix). Terminal states
 * (`completed`, `failed`, `cancelled`) have no outgoing edges. Every state
 * may transition to `failed` (unrecoverable error) or `cancelled` (user
 * SIGINT / explicit abort) — those edges are listed explicitly so
 * `isValidTransition` can validate uniformly.
 */
export const STATE_TRANSITIONS: Readonly<Record<WorkflowState, readonly WorkflowState[]>> = {
  created: ['requirements_intake', 'failed', 'cancelled'],
  requirements_intake: ['risk_scoring', 'failed', 'cancelled'],
  risk_scoring: ['design', 'failed', 'cancelled'],
  design: ['design_gate', 'failed', 'cancelled'],
  // design_gate advances to writing on pass, or blocks for review (gate
  // engine, W9-T2). A rejected gate currently fails the workflow; the
  // design_gate → design revise-and-retry edge is legal but reserved for
  // a future "request changes" flow.
  design_gate: ['writing', 'design', 'failed', 'cancelled'],
  writing: ['writing_gate', 'failed', 'cancelled'],
  writing_gate: ['ready_to_run', 'writing', 'failed', 'cancelled'],
  // ready_to_run advances to `running` if --run was set; otherwise the
  // workflow completes here.
  ready_to_run: ['running', 'completed', 'failed', 'cancelled'],
  running: ['classifying', 'failed', 'cancelled'],
  // classifying routes by the classifier's suggestedAction (W5-T1/W8-T3):
  // 'heal_locator' → healing, 'create_defect' → defect_triage, else completed.
  classifying: ['healing', 'defect_triage', 'completed', 'failed', 'cancelled'],
  // healing → running re-verifies an applied heal; healing → defect_triage
  // files the run's create_defect failures after the heal attempt (defect 14),
  // otherwise healing completes.
  healing: ['running', 'defect_triage', 'completed', 'failed', 'cancelled'],
  defect_triage: ['completed', 'failed', 'cancelled'],
  completed: [],
  failed: [],
  cancelled: [],
};

export const TERMINAL_STATES: ReadonlySet<WorkflowState> = new Set<WorkflowState>([
  'completed',
  'failed',
  'cancelled',
]);

export function isTerminal(state: WorkflowState): boolean {
  return TERMINAL_STATES.has(state);
}

export function isValidTransition(from: WorkflowState, to: WorkflowState): boolean {
  const allowed = STATE_TRANSITIONS[from];
  return allowed.includes(to);
}

/**
 * Map a workflow state to the v4-framework phase that owns it. Used as the
 * `phase` field on audit-log entries the orchestrator writes itself
 * (transitions, gate evaluations, workflow lifecycle). Skill audit entries
 * use the skill's own declared phase.
 */
export function phaseForState(state: WorkflowState): Phase {
  switch (state) {
    case 'created':
    case 'completed':
    case 'failed':
    case 'cancelled':
      return 'ORCHESTRATION';
    case 'requirements_intake':
    case 'risk_scoring':
      return 'REQUIREMENTS';
    case 'design':
    case 'design_gate':
      return 'DESIGN';
    case 'writing':
    case 'writing_gate':
      return 'WRITING';
    case 'ready_to_run':
    case 'running':
    case 'classifying':
    case 'healing':
    case 'defect_triage':
      return 'EXECUTION';
  }
}
