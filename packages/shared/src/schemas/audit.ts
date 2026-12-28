import { z } from 'zod';
import { Phase } from './workflow.js';

export const Actor = z.enum(['agent', 'human', 'system']);
export type Actor = z.infer<typeof Actor>;

export const ModelCall = z.object({
  model: z.string(),
  inputTokens: z.number().int().nonnegative(),
  outputTokens: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative().optional(),
  cacheWriteTokens: z.number().int().nonnegative().optional(),
  latencyMs: z.number().int().nonnegative(),
  costUsdCents: z.number().int().nonnegative(),
  retries: z.number().int().nonnegative().default(0),
});
export type ModelCall = z.infer<typeof ModelCall>;

export const AuditEvent = z.enum([
  'workflow.created',
  'workflow.state_changed',
  'workflow.completed',
  'workflow.failed',
  'workflow.cancelled',
  'workflow.cost_cap_exceeded',

  'skill.invoked',
  'skill.completed',
  'skill.failed',
  'skill.retry',

  'model.called',
  'model.failed',

  'tool.called',
  'tool.failed',
  'tool.denied',

  'mcp.connected',
  'mcp.connection_failed',

  'gate.evaluated',
  'gate.passed',
  'gate.blocked',
  'gate.approved',
  'gate.rejected',
  'gate.expired',

  // unified review records (v0.6): one entry per decision, bound to the proposal hash
  'review.decided',

  'artifact.created',
  'artifact.updated',
  'artifact.deleted',

  'execution.started',
  'execution.completed',
  'execution.failed',

  'generation.validated',
  'generation.published',
  'generation.failed',

  // xray (network capture) — hash-chained like everything else.
  'xray.capture', // a net_run + its requests were persisted
  'xray.diff', // a run was diffed against a baseline
  'xray.baseline.set', // a baseline was pinned/cleared

  'audit.verified',
  'system.config_changed',
]);
export type AuditEvent = z.infer<typeof AuditEvent>;

export const AuditEntry = z.object({
  id: z.string(),
  workflowId: z.string(),
  phase: Phase,
  skillId: z.string().nullable(),
  event: AuditEvent,
  payload: z.record(z.string(), z.unknown()),
  modelCall: ModelCall.nullable(),
  prevHash: z.string(),
  hash: z.string(),
  timestamp: z.string(),
  actor: Actor,
  actorId: z.string().nullable(),
});
export type AuditEntry = z.infer<typeof AuditEntry>;

/**
 * Genesis hash: 64 hex zeros. The first audit entry's `prevHash` is set to this
 * sentinel; subsequent entries chain off the prior entry's `hash`.
 */
export const GENESIS_HASH = '0'.repeat(64);
