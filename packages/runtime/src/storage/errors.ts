/**
 * Storage-layer error. A thin local class for v0.1 — folds into the shared
 * QairaError hierarchy in W9-T4 (`packages/shared/src/errors.ts`).
 */
export class StorageError extends Error {
  readonly code: string;
  override readonly cause?: unknown;
  readonly context?: Record<string, unknown>;

  constructor(
    code: string,
    message: string,
    opts: { cause?: unknown; context?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
    if (opts.cause !== undefined) this.cause = opts.cause;
    if (opts.context !== undefined) this.context = opts.context;
  }
}
