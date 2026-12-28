/**
 * The agent loop (Qaira 0.2, docs/internal/QAIRA_Agent_Design.md §3): a model
 * call; if the model asked for tools, run them and feed back the results;
 * repeat until the model ends its turn, the step limit or budget is reached,
 * the user cancels, or the model call fails.
 *
 * Every model call is audited with its cost (hard rule 7), so `CostTracker`
 * enforces the session budget from the same records as a workflow's.
 */
import { CostTracker } from '../cost/tracker.js';
import { providerUnavailableReason } from '../llm/provider-errors.js';
import type { LlmCallResult, LlmClientLike, LlmContentPart, LlmMessage } from '../llm/types.js';
import type { SqliteDatabase } from '../storage/sqlite.js';
import { executeToolCall, type ToolCallReport } from './execute.js';
import type { ToolRegistry } from './registry.js';
import type { PermissionBroker, ToolContext } from './types.js';

/** Defaults from the approved design (§3). */
export const DEFAULT_AGENT_LIMITS = {
  maxStepsPerTurn: 40,
  maxCallsPerSession: 150,
  maxCostUsdCents: 300,
} as const;

export interface AgentLimits {
  /** Most model calls for one user message. */
  maxStepsPerTurn: number;
  /** Most model calls in the whole session. */
  maxCallsPerSession: number;
  /** Most spend in the whole session, in US cents. */
  maxCostUsdCents: number;
}

/** Why a turn ended. */
export type TurnStopReason = 'end_turn' | 'step_limit' | 'budget' | 'cancelled' | 'error';

/** What happens during a turn, for the front ends. */
export type AgentEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call'; toolCallId: string; tool: string; input: unknown }
  | { type: 'tool_result'; report: ToolCallReport }
  | { type: 'model_call'; model: string; costUsdCents: number; sessionCostUsdCents: number }
  | { type: 'turn_finished'; result: TurnResult };

export interface TurnResult {
  stopReason: TurnStopReason;
  /** The model's final text for the turn (empty if it ended without any). */
  text: string;
  /** Model calls made in this turn. */
  steps: number;
  toolCalls: ToolCallReport[];
  /** Spend in this turn, in US cents. */
  costUsdCents: number;
  /** Set when the turn stopped for anything but `end_turn`. */
  detail?: string;
}

export interface AgentSessionOptions {
  llm: LlmClientLike;
  registry: ToolRegistry;
  broker: PermissionBroker;
  systemPrompt: string;
  projectRoot: string;
  /** The session's workflow row: audit entries and the budget belong to it. */
  workflowId: string;
  auditLogger: ToolContext['auditLogger'];
  /** The workflow database, read for the session's spend. */
  db: SqliteDatabase;
  limits?: Partial<AgentLimits>;
  model?: string;
  maxTokens?: number;
  onEvent?: (event: AgentEvent) => void;
  /** An earlier conversation to continue (a resumed session). */
  history?: readonly LlmMessage[];
}

export class AgentSession {
  /** The conversation so far, oldest first. */
  readonly messages: LlmMessage[] = [];
  private readonly limits: AgentLimits;
  private readonly costs: CostTracker;
  /** Workflows started by tools (`qaira test`, `run`, `fix`): their spend counts too. */
  private readonly childWorkflows = new Set<string>();

  constructor(private readonly opts: AgentSessionOptions) {
    this.limits = { ...DEFAULT_AGENT_LIMITS, ...opts.limits };
    this.costs = new CostTracker(opts.db);
    if (opts.history !== undefined) this.messages.push(...opts.history);
  }

  /**
   * Forget the conversation (`/clear`). The budget is for the whole session,
   * so spending so far still counts.
   */
  reset(): void {
    this.messages.length = 0;
  }

  /** Spend so far in this session, in US cents. */
  sessionCostUsdCents(): number {
    return this.spend().usdCents;
  }

  /** Model calls and spend of the session and of every workflow its tools started. */
  private spend(): { calls: number; usdCents: number } {
    let calls = 0;
    let usdCents = 0;
    for (const id of [this.opts.workflowId, ...this.childWorkflows]) {
      const s = this.costs.current(id);
      calls += s.calls;
      usdCents += s.usdCents;
    }
    return { calls, usdCents };
  }

  /**
   * Send a user message and run the loop until the turn ends.
   *
   * @param text What the user asked.
   * @param signal Cancels the current model call or tool, ending the turn.
   */
  async send(
    text: string,
    signal: AbortSignal = new AbortController().signal,
  ): Promise<TurnResult> {
    this.appendUser([{ type: 'text', text }]);
    const toolCalls: ToolCallReport[] = [];
    const startCost = this.sessionCostUsdCents();
    let steps = 0;
    let lastText = '';
    const end = (stopReason: TurnStopReason, detail?: string): TurnResult => {
      const result: TurnResult = {
        stopReason,
        text: lastText,
        steps,
        toolCalls,
        costUsdCents: this.sessionCostUsdCents() - startCost,
        ...(detail !== undefined ? { detail } : {}),
      };
      this.emit({ type: 'turn_finished', result });
      return result;
    };

    for (;;) {
      if (signal.aborted) return end('cancelled', 'Cancelled by the user.');
      if (steps >= this.limits.maxStepsPerTurn) {
        return end(
          'step_limit',
          `Stopped after ${steps} steps (agent.maxStepsPerTurn). Ask to continue if more is needed.`,
        );
      }
      const spent = this.spend();
      const breach =
        spent.calls + 1 > this.limits.maxCallsPerSession
          ? ('calls' as const)
          : spent.usdCents > this.limits.maxCostUsdCents
            ? ('usd' as const)
            : null;
      if (breach !== null) {
        this.auditBudget(breach);
        return end(
          'budget',
          breach === 'calls'
            ? `The session reached its limit of ${this.limits.maxCallsPerSession} model calls (agent.maxCallsPerSession).`
            : `The session reached its budget of $${(this.limits.maxCostUsdCents / 100).toFixed(2)} (agent.maxCostUsdCents).`,
        );
      }

      let response: LlmCallResult;
      try {
        response = await this.opts.llm.call({
          systemPrompt: this.opts.systemPrompt,
          userPrompt: '',
          // A snapshot: the conversation keeps growing after the call returns.
          messages: this.messages.map((m) => ({ ...m, content: [...m.content] })),
          tools: this.opts.registry.toolDefs(),
          toolChoice: { type: 'auto' },
          cache: true,
          signal,
          ...(this.opts.model !== undefined ? { model: this.opts.model } : {}),
          ...(this.opts.maxTokens !== undefined ? { maxTokens: this.opts.maxTokens } : {}),
          onText: (delta) => this.emit({ type: 'text_delta', text: delta }),
        });
      } catch (err) {
        if (signal.aborted) return end('cancelled', 'Cancelled by the user.');
        const outage = providerUnavailableReason(err);
        const message = err instanceof Error ? err.message : String(err);
        return end('error', outage ?? message);
      }
      steps++;
      this.auditModelCall(response);
      this.emit({
        type: 'model_call',
        model: response.model,
        costUsdCents: response.costUsdCents,
        sessionCostUsdCents: this.sessionCostUsdCents(),
      });
      this.messages.push(
        response.assistantMessage ?? {
          role: 'assistant',
          content: [
            ...(response.output.length > 0
              ? [{ type: 'text' as const, text: response.output }]
              : []),
            ...response.toolCalls.map((c) => ({
              type: 'tool_call' as const,
              id: c.id,
              name: c.name,
              input: c.input,
            })),
          ],
        },
      );
      if (response.output.length > 0) lastText = response.output;
      if (response.toolCalls.length === 0) {
        return response.stopReason === 'max_tokens'
          ? end('end_turn', 'The reply was cut off at the output limit.')
          : end('end_turn');
      }

      // Every tool call needs a result before the next model call, even when
      // the user cancels part-way: providers reject a dangling call.
      const results: LlmContentPart[] = [];
      for (const call of response.toolCalls) {
        // One reply can ask for several costly tools (each generate_tests is a
        // workflow): once the budget is spent, the rest are not run.
        if (this.spend().usdCents >= this.limits.maxCostUsdCents) {
          results.push({
            type: 'tool_result',
            toolCallId: call.id,
            content: 'Not run: the session budget is used up.',
            isError: true,
          });
          continue;
        }
        this.emit({ type: 'tool_call', toolCallId: call.id, tool: call.name, input: call.input });
        const report = await executeToolCall({
          call,
          registry: this.opts.registry,
          broker: this.opts.broker,
          ctx: {
            projectRoot: this.opts.projectRoot,
            workflowId: this.opts.workflowId,
            auditLogger: this.opts.auditLogger,
            signal,
          },
        });
        toolCalls.push(report);
        for (const id of report.result.childWorkflowIds ?? []) this.childWorkflows.add(id);
        this.emit({ type: 'tool_result', report });
        results.push({
          type: 'tool_result',
          toolCallId: call.id,
          content: report.result.content,
          ...(report.result.isError === true ? { isError: true } : {}),
        });
      }
      this.appendUser(results);
    }
  }

  /** Add parts as a user message, merging into a trailing user message. */
  private appendUser(parts: LlmContentPart[]): void {
    const last = this.messages[this.messages.length - 1];
    if (last?.role === 'user') last.content.push(...parts);
    else this.messages.push({ role: 'user', content: parts });
  }

  private emit(event: AgentEvent): void {
    this.opts.onEvent?.(event);
  }

  private auditModelCall(response: LlmCallResult): void {
    this.opts.auditLogger.append({
      workflowId: this.opts.workflowId,
      phase: 'ORCHESTRATION',
      skillId: 'agent',
      event: 'model.called',
      payload: {
        kind: 'agent.step',
        stopReason: response.stopReason,
        toolCalls: response.toolCalls.map((c) => c.name),
      },
      modelCall: {
        model: response.model,
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
        ...(response.usage.cacheReadTokens !== undefined
          ? { cacheReadTokens: response.usage.cacheReadTokens }
          : {}),
        ...(response.usage.cacheWriteTokens !== undefined
          ? { cacheWriteTokens: response.usage.cacheWriteTokens }
          : {}),
        latencyMs: response.latencyMs,
        costUsdCents: response.costUsdCents,
        retries: 0,
      },
      actor: 'agent',
    });
  }

  private auditBudget(breach: 'calls' | 'usd'): void {
    this.opts.auditLogger.append({
      workflowId: this.opts.workflowId,
      phase: 'ORCHESTRATION',
      skillId: 'agent',
      event: 'workflow.cost_cap_exceeded',
      payload: {
        kind: 'agent.budget',
        breach,
        ...this.spend(),
        limits: this.limits,
      },
      actor: 'system',
    });
  }
}
