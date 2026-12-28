/**
 * The agent's tool contract (Qaira 0.2, docs/internal/QAIRA_Agent_Design.md §5).
 * A tool is a typed capability the model may call: its input is validated
 * before anything runs, its permission class decides whether it runs, asks or
 * is refused, and its result is shaped (truncated, redacted, fenced) before
 * the model sees it.
 */
import type { AuditLogger } from '../audit/audit-logger.js';
import type { SchemaLike } from '../skills/types.js';

/** What a tool can affect (design §6.1). */
export type PermissionClass = 'read' | 'observe' | 'write' | 'execute' | 'external';

/** A tool result as the model will read it. */
export interface ToolResultForModel {
  content: string;
  isError?: boolean;
  /**
   * Workflows the tool started (`qaira test`, `run`, `fix` run as their own
   * workflows). Not sent to the model: the session adds their spending to its
   * budget.
   */
  childWorkflowIds?: string[];
  /**
   * Workflows the tool left waiting at a review gate (a design/writing review,
   * or a queued fix). Not sent to the model: a headless session that leaves any
   * exits 2, so CI does not read unwritten tests as success.
   */
  pausedForReview?: string[];
}

/** A permission question put to the broker (and, interactively, to the user). */
export interface PermissionRequest {
  tool: string;
  permission: PermissionClass;
  /** The validated input. */
  input: unknown;
  /** One line saying what the call will do, e.g. "Write 2 files to tests/checkout/". */
  summary: string;
  /** Optional detail to show before deciding, such as a diff. */
  preview?: string;
  /**
   * What an "allow for this session" answer covers, e.g. `POST /api/cart`.
   * Defaults to the tool name.
   */
  grantScope?: string;
}

export type PermissionDecision = { allowed: true } | { allowed: false; reason: string };

/** Decides whether a tool call may run (design §6; implemented in ticket A4). */
export interface PermissionBroker {
  decide(request: PermissionRequest): Promise<PermissionDecision>;
}

/** What every tool receives when it runs. */
export interface ToolContext {
  /** Project root; tools never touch files outside it. */
  projectRoot: string;
  /** The session's workflow id, for audit entries and records. */
  workflowId: string;
  auditLogger: AuditLogger;
  /** Aborted on cancellation or when the tool's time limit passes. */
  signal: AbortSignal;
}

/**
 * A capability the agent may call.
 *
 * @typeParam I The validated input.
 * @typeParam O What `run` returns before it is shaped for the model.
 */
export interface AgentTool<I = unknown, O = unknown> {
  /** snake_case name the model calls, e.g. `run_tests`. */
  name: string;
  /** What the tool does and when to use it, written for the model. */
  description: string;
  /** Validates the model's input; `parse` throws on invalid input. */
  input: SchemaLike<I>;
  permission: PermissionClass;
  /** Hard time limit for one call. */
  timeoutMs: number;
  /** One line for permission prompts and the session log. */
  summarize(input: I): string;
  /** Optional detail for permission prompts (a diff, a request). */
  preview?(input: I, ctx: ToolContext): Promise<string | undefined>;
  /**
   * Narrows a session grant to calls like this one (say, the same method and
   * path) instead of every call of the tool.
   */
  grantScope?(input: I): string;
  run(input: I, ctx: ToolContext): Promise<O>;
  /** Shape the output for the model: concise, redacted, untrusted parts fenced. */
  present(output: O): ToolResultForModel;
}
