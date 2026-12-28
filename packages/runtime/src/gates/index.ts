export {
  decideGateAction,
  confidenceBucket,
  DEFAULT_GATE_MATRIX,
  type ConfidenceBucket,
  type DecideGateArgs,
} from './decision-matrix.js';

export {
  evaluateGate,
  blockedReasonFor,
  assertGateState,
  type EvaluateGateArgs,
  type GateDecision,
} from './engine.js';
