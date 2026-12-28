import Anthropic from '@anthropic-ai/sdk';
import { LlmError } from '@qaira/shared';
import { readAnthropicApiKey } from '../config/env.js';
import { computeCostUsdCents } from './cost.js';
import { toProviderError, type ProviderFetch } from './provider-errors.js';
import { anthropicStrictify } from './strictify.js';
import { assistantMessageFrom, toolResultsFirst } from './conversation.js';
import type { LlmCallOptions, LlmCallResult, LlmContentPart, LlmUsage, ToolCall } from './types.js';

/**
 * Default model used for v0.1 — single-tier per the Architecture §11.1
 * decision (all skill tiers map to Sonnet until v0.5 introduces real
 * routing).
 */
export const DEFAULT_LLM_MODEL = 'claude-sonnet-5-5';

/**
 * Default max output tokens per call. The DataSchemas §8 executeSkill
 * contract uses 4096, which is enough for any v0.1 skill output.
 */
export const DEFAULT_MAX_TOKENS = 4096;

/**
 * Subset of the Anthropic SDK we depend on. Tests inject a fake matching
 * this shape; production passes a real `Anthropic` instance. Decoupling
 * here means LlmClient tests don't need to mock the entire SDK module.
 */
export interface AnthropicLike {
  messages: {
    create: (
      params: MessagesCreateParams,
      opts?: MessagesCreateRequestOpts,
    ) => Promise<MessagesCreateResponse>;
    /**
     * The SDK's streaming helper. Production always has it and every call
     * streams; test fakes may implement only `create`.
     */
    stream?: (params: MessagesCreateParams, opts?: MessagesCreateRequestOpts) => MessageStreamLike;
  };
}

/** The slice of the SDK's `MessageStream` we use: its events and the assembled message. */
interface MessageStreamLike extends AsyncIterable<unknown> {
  finalMessage: () => Promise<MessagesCreateResponse>;
}

// Re-typed surface — narrower than the SDK's full `Messages.MessageCreateParams`.
// Keeping these lightweight prevents test fakes from depending on the SDK's
// 100+ field unions. The runtime types Anthropic ships (Messages.Message,
// MessageParam, etc.) are structurally compatible.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type MessagesCreateParams = Record<string, any>;
interface MessagesCreateRequestOpts {
  signal?: AbortSignal;
}
interface MessagesCreateResponse {
  id: string;
  model: string;
  stop_reason: string | null;
  content: Array<TextBlock | ToolUseBlock>;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens?: number | null;
    cache_creation_input_tokens?: number | null;
  };
}
interface TextBlock {
  type: 'text';
  text: string;
}
interface ToolUseBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: unknown;
}

export interface LlmClientOptions {
  /** Anthropic API key. Falls back to ANTHROPIC_API_KEY env var. */
  apiKey?: string;
  /**
   * Pre-built SDK client (or a test fake). When supplied, `apiKey` is
   * ignored. Tests and custom transports use this.
   */
  client?: AnthropicLike;
  /** Default model id; per-call override via LlmCallOptions.model. */
  defaultModel?: string;
  /** Default max output tokens; per-call override available. */
  defaultMaxTokens?: number;
  /** The variable the key came from, named in the "key rejected" message. */
  apiKeyEnv?: string;
  /** Custom fetch for the SDK (proxies, tests). */
  fetch?: ProviderFetch;
  /** SDK retry count for transient errors; the SDK default when omitted. */
  maxRetries?: number;
}

/**
 * Thin wrapper around the Anthropic SDK that gives us:
 *   - a single chokepoint for the audit log to trace LLM calls
 *   - cost computation (cents, integer, rounded up)
 *   - latency measurement
 *   - normalised usage shape (camelCase + cache tokens flattened)
 *   - normalised tool_use parsing
 *
 * NOT in scope: retry on validation failure, prompt caching headers, model
 * tier routing. Those land in W2-T3 (SkillRunner) and v0.5 (TieredLlmRouter)
 * respectively.
 */
export class LlmClient {
  // The SDK is constructed lazily on first call() so commands that
  // never need an LLM (qaira review with no pending gates,
  // qaira snapshot capture, qaira run --no-classify --no-heal --no-defect)
  // can boot without ANTHROPIC_API_KEY. The W11-T4 friction message
  // surfaces at the moment we'd actually need to talk to Anthropic.
  private client: AnthropicLike | null;
  private readonly explicitApiKey: string | undefined;
  private readonly defaultModel: string;
  private readonly defaultMaxTokens: number;

  constructor(opts: LlmClientOptions = {}) {
    this.client = opts.client ?? null;
    this.explicitApiKey = opts.apiKey;
    this.defaultModel = opts.defaultModel ?? DEFAULT_LLM_MODEL;
    this.defaultMaxTokens = opts.defaultMaxTokens ?? DEFAULT_MAX_TOKENS;
    this.apiKeyEnv = opts.apiKeyEnv;
    this.fetch = opts.fetch;
    this.maxRetries = opts.maxRetries;
  }

  private readonly apiKeyEnv: string | undefined;
  private readonly fetch: ProviderFetch | undefined;
  private readonly maxRetries: number | undefined;

  /**
   * Materialize the Anthropic SDK on first use. Throws an
   * `LlmError(qaira.llm.api_key_missing)` (with the console URL)
   * when neither an injected client nor a usable API key is available.
   */
  private resolveClient(): AnthropicLike {
    if (this.client !== null) return this.client;
    const apiKey = this.explicitApiKey ?? readAnthropicApiKey();
    if (apiKey === undefined || apiKey.trim().length === 0) {
      throw new LlmError({
        code: 'qaira.llm.api_key_missing',
        message:
          'ANTHROPIC_API_KEY is not set.\n' +
          'Get one at https://console.anthropic.com/settings/keys, then:\n' +
          '  export ANTHROPIC_API_KEY=sk-ant-…\n' +
          '`qaira doctor` will confirm the key is reachable.',
      });
    }
    const sdk = new Anthropic({
      apiKey,
      ...(this.fetch !== undefined ? { fetch: this.fetch as never } : {}),
      ...(this.maxRetries !== undefined ? { maxRetries: this.maxRetries } : {}),
    });
    // Cast: the SDK's `messages.create`/`stream` have overloaded signatures
    // and richer return types than our minimal AnthropicLike. We only iterate
    // the stream's events and await `finalMessage()`, so the contract holds.
    this.client = sdk as unknown as AnthropicLike;
    return this.client;
  }

  async call(opts: LlmCallOptions): Promise<LlmCallResult> {
    const client = this.resolveClient();
    const model = opts.model ?? this.defaultModel;
    // Claude 5.5-era models reject a forced tool_choice and sampling
    // parameters (HTTP 400): ask for the tool in the prompt instead, and let
    // the runner's schema validation and retry catch a plain-text reply.
    const forced =
      opts.toolChoice !== undefined && opts.toolChoice.type !== 'auto' && !forcesTools(model)
        ? opts.toolChoice
        : undefined;
    const system =
      forced === undefined ? opts.systemPrompt : opts.systemPrompt + toolInstruction(forced);
    const params: MessagesCreateParams = {
      model,
      max_tokens: opts.maxTokens ?? this.defaultMaxTokens,
      system:
        opts.cache === true
          ? [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }]
          : system,
      messages: anthropicMessages(opts),
    };
    if (opts.temperature !== undefined && acceptsSampling(model)) {
      params['temperature'] = opts.temperature;
    }
    if (opts.tools && opts.tools.length > 0) {
      // Strict tool use keeps the input schema-valid when the call cannot be forced.
      params['tools'] =
        forced === undefined
          ? opts.tools
          : opts.tools.map((t) => ({
              ...t,
              input_schema: anthropicStrictify(t.input_schema),
              strict: true,
            }));
    }
    if (opts.toolChoice !== undefined) {
      params['tool_choice'] = forced === undefined ? opts.toolChoice : { type: 'auto' };
    }
    if (opts.cache === true) addCacheBreakpoints(params);

    const reqOpts: MessagesCreateRequestOpts = {};
    if (opts.signal !== undefined) reqOpts.signal = opts.signal;

    const start = Date.now();
    let response: MessagesCreateResponse;
    try {
      if (client.messages.stream !== undefined) {
        // Stream so a long generation isn't bounded by a whole-call limit
        // (live test H1): each event is activity for the runner's idle
        // timeout, and streaming lifts the SDK's ~21k non-streaming max_tokens
        // guard. The SDK assembles the same Message `create` would return.
        const stream = client.messages.stream(params, reqOpts);
        for await (const event of stream) {
          opts.onActivity?.();
          const delta = (event as { type?: string; delta?: { type?: string; text?: string } })
            .delta;
          if (
            opts.onText !== undefined &&
            (event as { type?: string }).type === 'content_block_delta' &&
            delta?.type === 'text_delta' &&
            typeof delta.text === 'string'
          ) {
            opts.onText(delta.text);
          }
        }
        response = await stream.finalMessage();
      } else {
        response = await client.messages.create(params, reqOpts);
      }
    } catch (err) {
      // A rejected key becomes one plain message, not the SDK's raw JSON (defect 20).
      throw toProviderError(err, 'anthropic', this.apiKeyEnv);
    }
    const latencyMs = Date.now() - start;

    return mapResponse(response, latencyMs);
  }
}

/**
 * Whether a model accepts a forced `tool_choice` (`tool` / `any`). The Claude 3
 * and 4 families do; Claude Sonnet 5.5, Opus 5.5 and Fable 5.1 return HTTP 400,
 * and later models are assumed to follow them.
 */
export function forcesTools(model: string): boolean {
  return /^claude-(?:3|(?:sonnet|opus|haiku)-4)/u.test(model);
}

/** Whether a model accepts `temperature`: Claude 4.6 and older (4.7+ reject it). */
export function acceptsSampling(model: string): boolean {
  return /^claude-(?:3|(?:sonnet|opus|haiku)-4-[0-6](?!\d))/u.test(model);
}

/** The prompt line that replaces a forced tool choice. */
function toolInstruction(choice: { type: 'tool'; name: string } | { type: 'any' }): string {
  const tool = choice.type === 'tool' ? `the \`${choice.name}\` tool` : 'one of the tools';
  return `\n\nAnswer by calling ${tool} exactly once, with your complete answer as its input. Do not answer in plain text.`;
}

/**
 * The `messages` array: one user turn for a single-shot call, or the whole
 * conversation. An assistant turn this client produced is replayed from its
 * own content blocks; anything else is built from the neutral parts.
 */
function anthropicMessages(opts: LlmCallOptions): Array<Record<string, unknown>> {
  if (opts.messages === undefined) return [{ role: 'user', content: anthropicUserContent(opts) }];
  return opts.messages.map((m) =>
    m.role === 'assistant' && m.providerData?.provider === 'anthropic'
      ? { role: 'assistant', content: m.providerData.items }
      : {
          role: m.role,
          content: (m.role === 'user' ? toolResultsFirst(m.content) : m.content).flatMap(
            anthropicPart,
          ),
        },
  );
}

function anthropicPart(part: LlmContentPart): Array<Record<string, unknown>> {
  switch (part.type) {
    case 'text':
      return [{ type: 'text', text: part.text }];
    case 'image':
      return [
        ...(part.image.label !== undefined ? [{ type: 'text', text: part.image.label }] : []),
        {
          type: 'image',
          source: { type: 'base64', media_type: part.image.mediaType, data: part.image.data },
        },
      ];
    case 'tool_call':
      return [{ type: 'tool_use', id: part.id, name: part.name, input: part.input }];
    case 'tool_result':
      return [
        {
          type: 'tool_result',
          tool_use_id: part.toolCallId,
          content: part.content,
          ...(part.isError === true ? { is_error: true } : {}),
        },
      ];
  }
}

/**
 * Prompt caching for a loop: breakpoints after the tools and on the newest
 * message, so each call reuses everything before it (the system prompt is
 * marked where it is built). Anthropic allows four breakpoints; this uses three.
 */
function addCacheBreakpoints(params: MessagesCreateParams): void {
  const tools = params['tools'] as Array<Record<string, unknown>> | undefined;
  if (tools !== undefined && tools.length > 0) {
    tools[tools.length - 1] = { ...tools[tools.length - 1], cache_control: { type: 'ephemeral' } };
  }
  const messages = params['messages'] as Array<{ content: unknown }>;
  const last = messages[messages.length - 1];
  if (last !== undefined && Array.isArray(last.content) && last.content.length > 0) {
    const blocks = last.content as Array<Record<string, unknown>>;
    blocks[blocks.length - 1] = {
      ...blocks[blocks.length - 1],
      cache_control: { type: 'ephemeral' },
    };
  }
}

/**
 * A plain string for text-only calls (unchanged wire format); otherwise the
 * prompt text followed by each image's label and base64 `image` block.
 */
function anthropicUserContent(opts: LlmCallOptions): string | Array<Record<string, unknown>> {
  if (opts.images === undefined || opts.images.length === 0) return opts.userPrompt;
  const blocks: Array<Record<string, unknown>> = [{ type: 'text', text: opts.userPrompt }];
  for (const img of opts.images) {
    if (img.label !== undefined) blocks.push({ type: 'text', text: img.label });
    blocks.push({
      type: 'image',
      source: { type: 'base64', media_type: img.mediaType, data: img.data },
    });
  }
  return blocks;
}

function mapResponse(response: MessagesCreateResponse, latencyMs: number): LlmCallResult {
  const textBlocks = response.content.filter((b): b is TextBlock => b.type === 'text');
  const toolUseBlocks = response.content.filter((b): b is ToolUseBlock => b.type === 'tool_use');

  const output = textBlocks.map((b) => b.text).join('');
  const toolCalls: ToolCall[] = toolUseBlocks.map((b) => ({
    id: b.id,
    name: b.name,
    input: b.input,
  }));

  const usage: LlmUsage = {
    inputTokens: response.usage.input_tokens,
    outputTokens: response.usage.output_tokens,
  };
  if (
    response.usage.cache_read_input_tokens != null &&
    response.usage.cache_read_input_tokens > 0
  ) {
    usage.cacheReadTokens = response.usage.cache_read_input_tokens;
  }
  if (
    response.usage.cache_creation_input_tokens != null &&
    response.usage.cache_creation_input_tokens > 0
  ) {
    usage.cacheWriteTokens = response.usage.cache_creation_input_tokens;
  }

  return {
    output,
    toolCalls,
    usage,
    model: response.model,
    latencyMs,
    costUsdCents: computeCostUsdCents(response.model, usage),
    stopReason: response.stop_reason,
    // Replayed verbatim on the next turn of a conversation.
    assistantMessage: assistantMessageFrom(output, toolCalls, {
      provider: 'anthropic',
      items: response.content,
    }),
  };
}
