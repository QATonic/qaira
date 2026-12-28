/**
 * Run one tool call the model made (design §3, §5.1): validate the input, ask
 * the permission broker, run with a time limit and the session's abort signal,
 * shape the result, and audit the call whatever its outcome. A tool's failure
 * becomes an error result the model can adapt to; it never ends the session.
 */
import { createHash } from 'node:crypto';
import type { ToolCall } from '../llm/types.js';
import type { ToolRegistry } from './registry.js';
import { redactSecretsInText, truncateForModel } from './shape.js';
import type { PermissionBroker, ToolContext, ToolResultForModel } from './types.js';

export type ToolOutcome =
  | 'ok'
  | 'error'
  | 'denied'
  | 'cancelled'
  | 'timed_out'
  | 'invalid_input'
  | 'unknown_tool';

export interface ToolCallReport {
  toolCallId: string;
  tool: string;
  outcome: ToolOutcome;
  result: ToolResultForModel;
  durationMs: number;
  /** One line describing the call, for logs and front ends. */
  summary: string;
}

export interface ExecuteToolCallOptions {
  call: ToolCall;
  registry: ToolRegistry;
  broker: PermissionBroker;
  /** The session's context; `signal` is the session's cancellation signal. */
  ctx: ToolContext;
  now?: () => number;
}

/** Run one tool call and report it. Never throws for a tool's own failure. */
export async function executeToolCall(opts: ExecuteToolCallOptions): Promise<ToolCallReport> {
  const now = opts.now ?? Date.now;
  const started = now();
  const { call, ctx } = opts;
  const finish = (
    outcome: ToolOutcome,
    result: ToolResultForModel,
    summary: string,
    extra: Record<string, unknown> = {},
  ): ToolCallReport => {
    const durationMs = now() - started;
    audit(ctx, call, outcome, result, durationMs, summary, extra);
    return { toolCallId: call.id, tool: call.name, outcome, result, durationMs, summary };
  };

  const tool = opts.registry.get(call.name);
  if (tool === undefined) {
    return finish(
      'unknown_tool',
      {
        content: `Unknown tool "${call.name}". Use one of the tools you were given.`,
        isError: true,
      },
      call.name,
    );
  }

  let input: unknown;
  try {
    input = tool.input.parse(call.input);
  } catch (err) {
    return finish(
      'invalid_input',
      { content: `Invalid input for ${tool.name}: ${describeParseError(err)}`, isError: true },
      tool.name,
    );
  }

  const summary = safeSummary(() => tool.summarize(input), tool.name);
  if (ctx.signal.aborted) {
    return finish('cancelled', { content: 'Cancelled by the user.', isError: true }, summary);
  }

  const preview = tool.preview !== undefined ? await tool.preview(input, ctx) : undefined;
  const grantScope =
    tool.grantScope !== undefined
      ? safeSummary(() => tool.grantScope!(input), tool.name)
      : undefined;
  const decision = await opts.broker.decide({
    tool: tool.name,
    permission: tool.permission,
    input,
    summary,
    ...(preview !== undefined ? { preview } : {}),
    ...(grantScope !== undefined ? { grantScope } : {}),
  });
  if (!decision.allowed) {
    return finish(
      'denied',
      { content: `Not permitted: ${decision.reason}`, isError: true },
      summary,
      { permission: tool.permission, reason: decision.reason },
    );
  }

  // How the call was permitted (mode, flag, session grant, user), for the audit log.
  const granted = {
    permission: tool.permission,
    via: (decision as { via?: string }).via ?? 'broker',
  };
  const timeout = AbortSignal.timeout(tool.timeoutMs);
  const signal = AbortSignal.any([ctx.signal, timeout]);
  try {
    const output = await raceAbort(tool.run(input, { ...ctx, signal }), signal);
    const presented = tool.present(output);
    return finish(
      presented.isError === true ? 'error' : 'ok',
      { ...presented, content: truncateForModel(redactSecretsInText(presented.content)) },
      summary,
      granted,
    );
  } catch (err) {
    if (ctx.signal.aborted) {
      return finish(
        'cancelled',
        { content: 'Cancelled by the user.', isError: true },
        summary,
        granted,
      );
    }
    if (timeout.aborted) {
      return finish(
        'timed_out',
        {
          content: `${tool.name} did not finish within ${Math.round(tool.timeoutMs / 1000)} s.`,
          isError: true,
        },
        summary,
        granted,
      );
    }
    const code = (err as { code?: unknown }).code;
    const message = err instanceof Error ? err.message : String(err);
    return finish(
      'error',
      {
        content: truncateForModel(
          redactSecretsInText(
            `${tool.name} failed${typeof code === 'string' ? ` (${code})` : ''}: ${message}`,
          ),
        ),
        isError: true,
      },
      summary,
      granted,
    );
  }
}

/** Settle with `promise`, or reject as soon as `signal` aborts. */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

function describeParseError(err: unknown): string {
  const issues = (err as { issues?: Array<{ path?: unknown[]; message?: string }> }).issues;
  if (Array.isArray(issues) && issues.length > 0) {
    return issues
      .slice(0, 5)
      .map((i) => `${(i.path ?? []).join('.') || '(input)'}: ${i.message ?? 'invalid'}`)
      .join('; ');
  }
  return err instanceof Error ? err.message : String(err);
}

function safeSummary(fn: () => string, fallback: string): string {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

/** Every call is audited, including refused and failed ones (design §8.3). */
function audit(
  ctx: ToolContext,
  call: ToolCall,
  outcome: ToolOutcome,
  result: ToolResultForModel,
  durationMs: number,
  summary: string,
  extra: Record<string, unknown>,
): void {
  const event =
    outcome === 'ok' ? 'tool.called' : outcome === 'denied' ? 'tool.denied' : 'tool.failed';
  ctx.auditLogger.append({
    workflowId: ctx.workflowId,
    phase: 'ORCHESTRATION',
    skillId: null,
    event,
    payload: {
      kind: 'agent.tool',
      tool: call.name,
      toolCallId: call.id,
      outcome,
      summary: redactSecretsInText(summary),
      input: truncateForModel(redactSecretsInText(JSON.stringify(call.input ?? null)), 4_000),
      durationMs,
      resultChars: result.content.length,
      resultSha256: createHash('sha256').update(result.content).digest('hex'),
      ...extra,
    },
    actor: 'agent',
  });
}
