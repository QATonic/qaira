/**
 * Missing / rejected API key detection (defect 4). Kept free of imports so
 * the CLI entry point can use it without loading @qaira/runtime at startup.
 */

/** The error a model-only command returns when the key is missing (exit 4). */
export const API_KEY_MISSING = 'qaira.llm.api_key_missing';

/** The provider rejected the key (401/403); see runtime llm/provider-errors (defect 20). */
export const API_KEY_REJECTED = 'qaira.llm.api_key_rejected';

/**
 * True when an error (or a failure reason string) means the API key is
 * missing or was rejected — an LLM error (exit 4), never an internal one.
 */
export function isLlmKeyError(err: unknown): boolean {
  if (err === null || err === undefined) return false;
  if (typeof err === 'object') {
    const e = err as { code?: unknown; message?: unknown };
    if (e.code === API_KEY_MISSING || e.code === API_KEY_REJECTED) return true;
    return isLlmKeyError(typeof e.message === 'string' ? e.message : null);
  }
  // Provider wording only: a bare HTTP 401 could come from an MCP tracker.
  return (
    typeof err === 'string' &&
    /API_KEY is not set|api_key_missing|api_key_rejected|API key rejected by|authentication_error|invalid x-api-key|Incorrect API key provided/i.test(
      err,
    )
  );
}

/** A model call hit Qaira's idle or overall time limit (runtime skills/runner.ts). */
export const LLM_TIMEOUT = 'qaira.llm.timeout';

/**
 * True when an error (or failure reason) is provider-side: a missing or
 * rejected key, a model-call timeout, a rate limit, overload, or no
 * connection. These are LLM errors (exit 4), not Qaira bugs (live test H1).
 */
export function isLlmFailure(err: unknown): boolean {
  if (isLlmKeyError(err)) return true;
  if (err === null || err === undefined) return false;
  if (typeof err === 'object') {
    const e = err as { code?: unknown; message?: unknown };
    if (typeof e.code === 'string' && e.code.startsWith('qaira.llm.')) return true;
    return isLlmFailure(typeof e.message === 'string' ? e.message : null);
  }
  return (
    typeof err === 'string' &&
    /^Model call for \S+ timed out|rate_limit_error|overloaded_error|^Connection error/i.test(err)
  );
}
