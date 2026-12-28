import { z } from 'zod';
import { Mode, RiskLevel } from './workflow.js';

export const GateType = z.enum([
  'design_review',
  'writing_review',
  'execution_review',
  'healing_review',
  'visual_review',
  'defect_triage',
]);
export type GateType = z.infer<typeof GateType>;

export const GateAction = z.enum(['auto_approve', 'notify', 'review', 'deep_review', 'skip']);
export type GateAction = z.infer<typeof GateAction>;

export const GateStatus = z.enum(['pending', 'approved', 'rejected', 'expired']);
export type GateStatus = z.infer<typeof GateStatus>;

export const Gate = z.object({
  id: z.string(),
  workflowId: z.string(),
  skillId: z.string(),
  gateType: GateType,
  riskLevel: RiskLevel,
  confidence: z.number().min(0).max(1),
  requiredAction: GateAction,
  status: GateStatus,
  payload: z.record(z.string(), z.unknown()),
  resolvedBy: z.string().nullable(),
  resolutionReason: z.string().nullable(),
  createdAt: z.string(),
  resolvedAt: z.string().nullable(),
});
export type Gate = z.infer<typeof Gate>;

export const GatePolicy = z.object({
  // Partial: a policy may leave out modes and risk levels.
  byMode: z.partialRecord(Mode, z.partialRecord(RiskLevel, GateAction)),
});
export type GatePolicy = z.infer<typeof GatePolicy>;
