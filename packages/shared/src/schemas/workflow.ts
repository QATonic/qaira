import { z } from 'zod';

export const Mode = z.enum(['LITE', 'FULL', 'TRUST']);
export type Mode = z.infer<typeof Mode>;

export const Phase = z.enum([
  'ORCHESTRATION',
  'REQUIREMENTS',
  'ARCHITECTURE',
  'DESIGN',
  'WRITING',
  'PREPARATION',
  'EXECUTION',
  'CICD',
  'LEARNING',
  'SPECIALIZED',
  'REPORTING',
]);
export type Phase = z.infer<typeof Phase>;

export const WorkflowState = z.enum([
  'created',
  'requirements_intake',
  'risk_scoring',
  'design',
  'design_gate',
  'writing',
  'writing_gate',
  'ready_to_run',
  'running',
  'classifying',
  'healing',
  'defect_triage',
  'completed',
  'failed',
  'cancelled',
]);
export type WorkflowState = z.infer<typeof WorkflowState>;

export const WorkflowStatus = z.enum(['running', 'blocked', 'succeeded', 'failed', 'cancelled']);
export type WorkflowStatus = z.infer<typeof WorkflowStatus>;

export const RiskLevel = z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']);
export type RiskLevel = z.infer<typeof RiskLevel>;

export const Priority = z.enum(['P0', 'P1', 'P2', 'P3']);
export type Priority = z.infer<typeof Priority>;

export const Workflow = z.object({
  id: z.string(),
  command: z.string(),
  args: z.record(z.string(), z.unknown()),
  state: WorkflowState,
  mode: Mode,
  status: WorkflowStatus,
  blockedReason: z.string().nullable(),
  cost: z.object({
    tokens: z.number().int().nonnegative(),
    usdCents: z.number().int().nonnegative(),
  }),
  createdAt: z.string(),
  updatedAt: z.string(),
  finishedAt: z.string().nullable(),
});
export type Workflow = z.infer<typeof Workflow>;
