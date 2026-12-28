import type { z } from 'zod';
import { assistantMessageFrom } from '../llm/conversation.js';
import { computeCostUsdCents } from '../llm/cost.js';
import type {
  LlmCallOptions,
  LlmCallResult,
  LlmClientLike,
  LlmUsage,
  ToolCall,
} from '../llm/types.js';
import { generateValid } from './schema-mock.js';

/**
 * Failure kinds the mock can throw on demand. SkillRunner (W2-T3) and the
 * orchestrator (W3-T1) will pattern-match on these to drive retry / cost-cap
 * behaviour; for v0.1 they're plain Error subclasses with a `.kind` discriminator.
 */
export type FailureKind =
  | 'rate_limit'
  | 'timeout'
  | 'auth'
  | 'invalid_request'
  | 'server_error'
  | 'network';

export class MockLlmFailure extends Error {
  readonly kind: FailureKind;
  constructor(kind: FailureKind, message?: string) {
    super(message ?? defaultMessageFor(kind));
    this.name = 'MockLlmFailure';
    this.kind = kind;
  }
}

function defaultMessageFor(kind: FailureKind): string {
  switch (kind) {
    case 'rate_limit':
      return 'rate limit exceeded';
    case 'timeout':
      return 'request timed out';
    case 'auth':
      return 'invalid API key';
    case 'invalid_request':
      return 'invalid request';
    case 'server_error':
      return 'server error';
    case 'network':
      return 'network error';
  }
}

/**
 * One queued response for scripted mode. Any fields omitted are filled with
 * sensible defaults at call time.
 */
export interface ScriptedResponse {
  /** Concatenated text output. Defaults to ''. */
  output?: string;
  /** Tool-use blocks in the response. Defaults to []. */
  toolCalls?: ToolCall[];
  /** Token usage. Defaults to small non-zero values for realism. */
  usage?: Partial<LlmUsage>;
  /** Model id echoed back. Defaults to constructor's defaultModel. */
  model?: string;
  /** Stop reason. Defaults to 'tool_use' if toolCalls present else 'end_turn'. */
  stopReason?: string | null;
  /** Per-call latency override (ms). Defaults to constructor's defaultLatencyMs. */
  latencyMs?: number;
}

/**
 * One queued schema-driven response. Generates a `submit` tool_use call whose
 * input is a minimal-valid example of the supplied Zod schema.
 */
export interface SchemaDrivenResponse {
  fromSchema: z.ZodTypeAny;
  /** Override the synthesised tool name (defaults to 'submit'). */
  toolName?: string;
  usage?: Partial<LlmUsage>;
  model?: string;
  latencyMs?: number;
}

/**
 * Queued failure — throws on the next call().
 */
export interface QueuedFailure {
  failure: { kind: FailureKind; message?: string };
}

type QueueEntry = ScriptedResponse | SchemaDrivenResponse | QueuedFailure;

export interface MockLlmClientOptions {
  /** Default model id reported in results. */
  defaultModel?: string;
  /** Default per-call latency (ms). 0 = instantaneous (fast tests). */
  defaultLatencyMs?: number;
  /**
   * Schema for default schema-driven mode. When set AND the queue is empty,
   * call() generates a fresh schema-valid response instead of throwing.
   */
  defaultSchema?: z.ZodTypeAny;
}

interface RecordedCall {
  opts: LlmCallOptions;
  result?: LlmCallResult;
  error?: Error;
}

const ULID_LIKE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
let _toolUseCounter = 0;
function nextToolUseId(): string {
  _toolUseCounter += 1;
  return `toolu_mock_${_toolUseCounter.toString(36)}`;
}

/**
 * In-memory LLM client for tests. See QAIRA_TestingStrategy.md §6.
 *
 * Two modes interleave on a single FIFO queue:
 *   - Scripted: fully-specified response object.
 *   - Schema-driven: { fromSchema } -> auto-generated valid output for that schema.
 * Plus failure injection via { failure: { kind } }.
 *
 * If the queue is empty AND `defaultSchema` is set, call() generates a fresh
 * response from defaultSchema. Otherwise it throws — unscripted calls are
 * almost always test bugs we want to surface loudly.
 */
export class MockLlmClient implements LlmClientLike {
  private readonly queue: QueueEntry[] = [];
  private readonly recorded: RecordedCall[] = [];
  private readonly defaultModel: string;
  private readonly defaultLatencyMs: number;
  private defaultSchema: z.ZodTypeAny | undefined;

  constructor(opts: MockLlmClientOptions = {}) {
    this.defaultModel = opts.defaultModel ?? 'claude-sonnet-4-6';
    this.defaultLatencyMs = opts.defaultLatencyMs ?? 0;
    this.defaultSchema = opts.defaultSchema;
  }

  // ── Queue manipulation ──────────────────────────────────────────────

  /** Append one or more responses to the FIFO queue. Chainable. */
  enqueue(...entries: Array<ScriptedResponse | SchemaDrivenResponse>): this {
    this.queue.push(...entries);
    return this;
  }

  /** Convenience alias for enqueue() that takes an array. Matches the doc snippet. */
  queueResponses(entries: Array<ScriptedResponse | SchemaDrivenResponse>): this {
    return this.enqueue(...entries);
  }

  /** Queue a failure that throws on the next call(). Chainable. */
  failNext(failure: { kind: FailureKind; message?: string }): this {
    this.queue.push({ failure });
    return this;
  }

  /** Set the schema used when the queue is empty (schema-driven default mode). */
  useSchemaDriven(schema: z.ZodTypeAny): this {
    this.defaultSchema = schema;
    return this;
  }

  /** Drop every queued entry and recorded call. Useful between test cases. */
  reset(): this {
    this.queue.length = 0;
    this.recorded.length = 0;
    return this;
  }

  // ── Introspection ───────────────────────────────────────────────────

  callCount(): number {
    return this.recorded.length;
  }

  allCalls(): readonly RecordedCall[] {
    return this.recorded;
  }

  lastCall(): RecordedCall | undefined {
    return this.recorded[this.recorded.length - 1];
  }

  /** Calls whose result emitted a tool_use with the given name. */
  callsByTool(name: string): readonly RecordedCall[] {
    return this.recorded.filter((c) => (c.result?.toolCalls ?? []).some((t) => t.name === name));
  }

  lastSystemPrompt(): string | undefined {
    return this.lastCall()?.opts.systemPrompt;
  }

  lastUserPrompt(): string | undefined {
    return this.lastCall()?.opts.userPrompt;
  }

  queueLength(): number {
    return this.queue.length;
  }

  // ── LlmClientLike implementation ────────────────────────────────────

  async call(opts: LlmCallOptions): Promise<LlmCallResult> {
    const recorded: RecordedCall = { opts };
    this.recorded.push(recorded);

    const entry = this.queue.shift();

    if (entry !== undefined && 'failure' in entry) {
      const err = new MockLlmFailure(entry.failure.kind, entry.failure.message);
      recorded.error = err;
      throw err;
    }

    let response: ScriptedResponse;
    if (entry !== undefined && 'fromSchema' in entry) {
      response = this.buildSchemaDriven(entry, opts);
    } else if (entry !== undefined) {
      response = entry;
    } else if (this.defaultSchema !== undefined) {
      response = this.buildSchemaDriven({ fromSchema: this.defaultSchema }, opts);
    } else {
      const err = new Error(
        `MockLlmClient: queue is empty and no defaultSchema is set. ` +
          `Call ${this.recorded.length} (system="${truncate(opts.systemPrompt)}") was unscripted.`,
      );
      recorded.error = err;
      throw err;
    }

    if (opts.signal?.aborted) {
      const err = new MockLlmFailure('timeout', 'aborted before response');
      recorded.error = err;
      throw err;
    }

    const latency = response.latencyMs ?? this.defaultLatencyMs;
    if (latency > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, latency));
    }

    const usage: LlmUsage = {
      inputTokens: response.usage?.inputTokens ?? 100,
      outputTokens: response.usage?.outputTokens ?? 50,
    };
    if (response.usage?.cacheReadTokens !== undefined)
      usage.cacheReadTokens = response.usage.cacheReadTokens;
    if (response.usage?.cacheWriteTokens !== undefined)
      usage.cacheWriteTokens = response.usage.cacheWriteTokens;

    const model = response.model ?? this.defaultModel;
    const toolCalls = response.toolCalls ?? [];
    const result: LlmCallResult = {
      output: response.output ?? '',
      toolCalls,
      usage,
      model,
      latencyMs: latency,
      costUsdCents: computeCostUsdCents(model, usage),
      stopReason:
        response.stopReason !== undefined
          ? response.stopReason
          : toolCalls.length > 0
            ? 'tool_use'
            : 'end_turn',
      assistantMessage: assistantMessageFrom(response.output ?? '', toolCalls),
    };
    // Stream the scripted text in one piece, as a provider would in several.
    if (opts.onText !== undefined && result.output.length > 0) opts.onText(result.output);
    recorded.result = result;
    return result;
  }

  private buildSchemaDriven(entry: SchemaDrivenResponse, opts: LlmCallOptions): ScriptedResponse {
    const generated = generateValid(entry.fromSchema);
    const toolName =
      entry.toolName ??
      (opts.toolChoice && opts.toolChoice.type === 'tool' ? opts.toolChoice.name : 'submit');
    const out: ScriptedResponse = {
      toolCalls: [
        {
          id: nextToolUseId(),
          name: toolName,
          input: generated,
        },
      ],
    };
    if (entry.usage !== undefined) out.usage = entry.usage;
    if (entry.model !== undefined) out.model = entry.model;
    if (entry.latencyMs !== undefined) out.latencyMs = entry.latencyMs;
    return out;
  }
}

function truncate(s: string, max = 40): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** Exported for tests that want to assert ULID-like ids (e.g. tool_use ids). */
export const ULID_LIKE_REGEX = ULID_LIKE;
