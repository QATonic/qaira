/**
 * Skill-execution error. Local to the runtime for v0.1 — folds into the
 * shared QairaError hierarchy at W9-T4 (`packages/shared/src/errors.ts`).
 */
export class SkillError extends Error {
  readonly code: string;
  readonly skillId?: string;
  readonly workflowId?: string;
  override readonly cause?: unknown;
  readonly context?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    opts: {
      skillId?: string;
      workflowId?: string;
      cause?: unknown;
      context?: Record<string, unknown>;
    } = {},
  ) {
    super(message);
    this.name = 'SkillError';
    this.code = code;
    if (opts.skillId !== undefined) this.skillId = opts.skillId;
    if (opts.workflowId !== undefined) this.workflowId = opts.workflowId;
    if (opts.cause !== undefined) this.cause = opts.cause;
    if (opts.context !== undefined) this.context = opts.context;
  }
}
