/**
 * Orchestrator state-handler registry. Public surface for the
 * orchestrator class — replace the old `state-handlers.ts` import
 * with `from './state-handlers/index.js'` (or just the directory
 * import; ESM resolves it).
 *
 * Restructured per A3 of IMPROVEMENT_PLAN.md: the original 665-line
 * monolith split into types.ts + helpers.ts + handlers.ts + this
 * registry.
 */
import type { Handler } from './types.js';
import type { WorkflowState } from '@qaira/shared';
import {
  cancelled,
  classifying,
  completed,
  created,
  defectTriage,
  design,
  designGate,
  failed,
  healing,
  readyToRun,
  requirementsIntake,
  riskScoring,
  running,
  writing,
  writingGate,
} from './handlers.js';

export const STATE_HANDLERS: Readonly<Record<WorkflowState, Handler>> = {
  created,
  requirements_intake: requirementsIntake,
  risk_scoring: riskScoring,
  design,
  design_gate: designGate,
  writing,
  writing_gate: writingGate,
  ready_to_run: readyToRun,
  running,
  classifying,
  // healing + defect_triage are wired (W5-T1 / W8-T3): `classifying`
  // routes here based on the classifier's suggestedAction. `healing`
  // auto-heals a broken locator (reuses the `qaira fix` flow);
  // `defect_triage` files a defect (reuses the `qaira explore` filer).
  healing,
  defect_triage: defectTriage,
  completed,
  failed,
  cancelled,
};

// Public type re-exports — the orchestrator imports these.
export type {
  Handler,
  HandlerDeps,
  HandlerEventEmitter,
  HandlerResult,
  SkillExecution,
  SkillRegistry,
} from './types.js';

// Used by orchestrator.ts for state-changed audit-event payload typing.
export { phaseForState } from '../state-machine.js';
