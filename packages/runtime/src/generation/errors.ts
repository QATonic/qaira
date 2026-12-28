import { QairaError } from '@qaira/shared';

/** Preserve the stable code through legacy workflows' string blockedReason field. */
export function generationError(code: string, message: string, cause?: unknown): QairaError {
  return new QairaError({
    code: `qaira.generation.${code}`,
    message: `qaira.generation.${code}: ${message}`,
    cause,
  });
}

/** Recover a preparation failure's code from a persisted workflow reason. */
export function generationErrorCode(reason: string | null): string | undefined {
  return reason?.match(/^(qaira\.generation\.[a-z_]+):/u)?.[1];
}

/**
 * The stable code at the start of a stored failure reason
 * (`qaira.<scope>.<symptom>: …`), e.g. `qaira.workflow.cost_cap_exceeded`.
 * The CLI reports it as the error code instead of a generic one.
 */
export function failureReasonCode(reason: string | null | undefined): string | undefined {
  return reason?.match(/^(qaira\.[a-z0-9_]+\.[a-z0-9_]+):/u)?.[1];
}
