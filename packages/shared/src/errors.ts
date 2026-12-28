/**
 * Qaira error class hierarchy + code namespace.
 *
 * Per CLAUDE.md "Error handling" + QAIRA_CLICommands.md §12:
 *
 *   - All thrown errors that are NOT bugs extend QairaError.
 *   - Each error carries a stable `code` (e.g. `qaira.llm.rate_limited`).
 *   - The CLI top-level catches QairaError and prints a structured
 *     block: code, message, optional detail/remediation/workflow id.
 *   - Unknown errors (non-QairaError) bubble as stack traces — those
 *     are bugs we want to fix, not user-friendly conditions.
 *
 * Most existing modules already use ad-hoc `*Error extends Error`
 * classes that match this shape (PageCaptureError, McpError,
 * SnapshotCaptureError, …). They're allowed to stay — this file
 * adds the umbrella `QairaError` base + the formatting helper the
 * CLI's top-level catch uses to render any of them uniformly.
 *
 * The `code` namespace convention:
 *
 *   qaira.<scope>.<symptom>
 *
 * Where <scope> is one of: cli, workflow, skill, gate, mcp, llm,
 * storage, openapi, healing, visual, snapshot_capture, snapshot_check,
 * snapshot_review, init, doctor, history, run, fix, test, explore,
 * config, mcp, audit, internal.
 */
export interface QairaErrorOptions {
  /** Stable machine-readable identifier (e.g. `qaira.llm.rate_limited`). */
  code: string;
  /** One-line user-facing message. */
  message: string;
  /** Optional second paragraph: detail + remediation hint. */
  detail?: string;
  /** Workflow id when the error belongs to a specific workflow run. */
  workflowId?: string;
  /** Skill id when the error originated inside a specific skill. */
  skillId?: string;
  /** Underlying cause (preserved for --debug stack walks). */
  cause?: unknown;
  /** Free-form key/value context (printed under --debug). */
  context?: Record<string, unknown>;
}

/**
 * Base class for every user-facing Qaira error. Subclasses exist
 * mostly for `instanceof` discrimination at the catch site (e.g.
 * `if (err instanceof LlmError) retryWithBackoff()`); they all
 * inherit the same shape and format identically through
 * `formatQairaError()`.
 *
 * Design choice: this stays compatible with the ad-hoc `*Error`
 * classes scattered through the runtime. Existing classes that
 * already match this shape (code, message, optional cause) can be
 * upgraded to `extends QairaError` opportunistically without
 * touching their callers — the formatter walks the duck-typed
 * shape.
 */
export class QairaError extends Error {
  readonly code: string;
  readonly detail?: string;
  readonly workflowId?: string;
  readonly skillId?: string;
  override readonly cause?: unknown;
  readonly context?: Record<string, unknown>;

  constructor(opts: QairaErrorOptions) {
    super(opts.message);
    this.name = 'QairaError';
    this.code = opts.code;
    if (opts.detail !== undefined) this.detail = opts.detail;
    if (opts.workflowId !== undefined) this.workflowId = opts.workflowId;
    if (opts.skillId !== undefined) this.skillId = opts.skillId;
    if (opts.cause !== undefined) this.cause = opts.cause;
    if (opts.context !== undefined) this.context = opts.context;
  }
}

// ── Subclass markers ────────────────────────────────────────────────
//
// Carrying just a name change, but the `instanceof` distinguisher is
// useful at catch sites that want to react differently per category
// (e.g. retry rate-limit but not auth-failure).

/** Workflow-orchestrator-level failures (FSM transitions, resume bugs). */
export class WorkflowError extends QairaError {
  constructor(opts: QairaErrorOptions) {
    super(opts);
    this.name = 'WorkflowError';
  }
}

/** Skill-runner-level failures (input validation, schema drift, retries exhausted). */
export class SkillError extends QairaError {
  constructor(opts: QairaErrorOptions) {
    super(opts);
    this.name = 'SkillError';
  }
}

/** Gate-engine-level failures (timeout, invalid mode, missing config). */
export class GateError extends QairaError {
  constructor(opts: QairaErrorOptions) {
    super(opts);
    this.name = 'GateError';
  }
}

/**
 * LLM-client-level failures (missing API key, rate-limit exhaustion,
 * malformed response). Formerly thrown as `Error` with a `code`
 * patched on after construction (the W11-T4 friction-fix path);
 * promoted to a real subclass per IMPROVEMENT_PLAN.md B3 so the
 * `(err as Error & { code?: string }).code = '…'` cast can go away.
 */
export class LlmError extends QairaError {
  constructor(opts: QairaErrorOptions) {
    super(opts);
    this.name = 'LlmError';
  }
}

/**
 * xray (network capture) failures: wrapper-config resolution, sidecar
 * ingest/parse, capture-session persistence. Code scope: `qaira.xray.*`.
 * Capture failures must never fail the underlying test run — the adapter
 * catches these and degrades to "no capture" with a warning.
 */
export class XrayError extends QairaError {
  constructor(opts: QairaErrorOptions) {
    super(opts);
    this.name = 'XrayError';
  }
}

// StorageError remains as an adapter class in its existing runtime
// module (runtime/storage/errors.ts) — it predates QairaError and
// the constructor signature differs. Folding it in is a follow-up
// that doesn't change observable behavior.

// ── Type-guard helpers ──────────────────────────────────────────────

/**
 * Duck-typed check for "Qaira-shaped" errors — covers QairaError
 * subclasses AND the ad-hoc `*Error` classes scattered through the
 * runtime (PageCaptureError, McpError, SnapshotCaptureError, …) that
 * carry a `code` field. The CLI top-level catch uses this so the
 * formatter handles any of them.
 */
export function isQairaShaped(err: unknown): err is { code: string; message: string } {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: unknown; message?: unknown };
  return typeof e.code === 'string' && typeof e.message === 'string';
}

// ── Formatter ───────────────────────────────────────────────────────

export interface FormatErrorOptions {
  /** When true, append a stack trace + context block. */
  debug?: boolean;
  /** Prefix glyph; defaults to "✗". --no-color may bypass this. */
  glyph?: string;
}

/**
 * Render a Qaira-shaped error as the CLI's standard error block per
 * QAIRA_CLICommands.md §12:
 *
 *   ✗ <error.code>: <message>
 *
 *     <detail>
 *
 *     workflow: <id>          (when present)
 *     skill:    <id>          (when present)
 *     --debug for stack trace (when not in debug mode)
 *
 * In `debug=true` mode, the stack trace + context block follow.
 *
 * The function accepts BOTH QairaError instances AND the ad-hoc
 * `*Error extends Error` classes (PageCaptureError, McpError,
 * SnapshotCaptureError, …) that share the {code, message} shape.
 * Anything else falls back to a generic "qaira.cli.crash" rendering.
 */
export function formatQairaError(err: unknown, opts: FormatErrorOptions = {}): string {
  const glyph = opts.glyph ?? '✗';
  if (!isQairaShaped(err)) {
    // Unknown / unstructured error — render minimally + a hint.
    const msg = err instanceof Error ? err.message : String(err);
    const lines = [`${glyph} qaira.cli.crash: ${msg}`];
    if (opts.debug === true && err instanceof Error && err.stack !== undefined) {
      lines.push('', err.stack);
    } else if (opts.debug !== true) {
      lines.push('', '  This is unexpected; please re-run with --debug for a stack trace.');
    }
    return lines.join('\n') + '\n';
  }

  const e = err as {
    code: string;
    message: string;
    detail?: string;
    workflowId?: string;
    skillId?: string;
    stack?: string;
    cause?: unknown;
    context?: Record<string, unknown>;
  };

  const lines: string[] = [`${glyph} ${e.code}: ${e.message}`];
  if (e.detail !== undefined && e.detail.length > 0) {
    lines.push('');
    for (const ln of e.detail.split('\n')) {
      lines.push(`  ${ln}`);
    }
  }

  const meta: string[] = [];
  if (e.workflowId !== undefined) meta.push(`  workflow: ${e.workflowId}`);
  if (e.skillId !== undefined) meta.push(`  skill:    ${e.skillId}`);
  if (meta.length > 0) {
    lines.push('');
    for (const ln of meta) lines.push(ln);
  }

  if (opts.debug !== true) {
    lines.push('');
    lines.push('  Re-run with --debug for a stack trace.');
  } else {
    if (e.context !== undefined && Object.keys(e.context).length > 0) {
      lines.push('');
      lines.push('  Context:');
      for (const [k, v] of Object.entries(e.context)) {
        lines.push(`    ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`);
      }
    }
    if (e.stack !== undefined) {
      lines.push('');
      lines.push(e.stack);
    }
    if (e.cause !== undefined) {
      lines.push('');
      lines.push('  Caused by:');
      const causeLines = formatQairaError(e.cause, { debug: true, glyph: '  →' })
        .split('\n')
        .map((l) => '    ' + l);
      for (const cl of causeLines) lines.push(cl);
    }
  }

  return lines.join('\n') + '\n';
}
