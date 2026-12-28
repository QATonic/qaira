import OpenAI from 'openai';
import { LlmError } from '@qaira/shared';
import { readOpenAiApiKey } from '../config/env.js';
import { computeCostUsdCents } from './cost.js';
import { toProviderError, type ProviderFetch } from './provider-errors.js';
import { openaiFunctionSchema } from './strictify.js';
import { assistantMessageFrom, toolResultsFirst } from './conversation.js';
import type { LlmCallOptions, LlmCallResult, LlmContentPart, LlmUsage, ToolCall } from './types.js';

/**
 * Default OpenAI model: the GPT-6 mid tier ($2 / $10 per million tokens).
 * Its function tools need the Responses API (see `usesResponsesApi`). Users
 * can override per-project via `llm.model` (e.g. `gpt-6-luna` for lower cost).
 */
export const DEFAULT_OPENAI_MODEL = 'gpt-6.1-sol';

/**
 * Whether a model is called through the Responses API. GPT-5, GPT-6 and the
 * o-series are reasoning models whose function tools Chat Completions rejects
 * (or allows only with reasoning off); the GPT-4 family stays on Chat
 * Completions, unchanged.
 */
export function usesResponsesApi(model: string): boolean {
  return !/^(?:gpt-4|gpt-3\.5|chatgpt-4)/u.test(model);
}

/** Output-token ceiling of the Responses-API models Qaira targets. */
const RESPONSES_MAX_OUTPUT_TOKENS = 128_000;

/** Matches LlmClient's default; enough for any v0.1 skill output. */
const DEFAULT_MAX_TOKENS = 4096;

/**
 * The slice of the OpenAI SDK we depend on. Tests inject a fake matching this
 * shape; production passes a real `OpenAI` instance. Mirrors the `AnthropicLike`
 * decoupling in client.ts so adapter tests don't mock the whole SDK.
 */
export interface OpenAiLike {
  chat: {
    completions: {
      // With `stream: true` the SDK resolves to an async iterable of chunks;
      // test fakes may still resolve to a complete response.
      create: (
        params: ChatCreateParams,
        opts?: ChatCreateRequestOpts,
      ) => Promise<ChatCreateResponse | AsyncIterable<ChatChunk>>;
    };
  };
  /** The Responses API (GPT-5 and later); test fakes for GPT-4 models may omit it. */
  responses?: {
    create: (
      params: ChatCreateParams,
      opts?: ChatCreateRequestOpts,
    ) => Promise<ResponsesResponse | AsyncIterable<ResponsesEvent>>;
  };
}

/** The fields of a Responses-API response we read. */
export interface ResponsesResponse {
  model: string;
  status?: string;
  incomplete_details?: { reason?: string } | null;
  output: Array<{
    type: string;
    id?: string;
    call_id?: string;
    name?: string;
    arguments?: string;
    content?: Array<{ type: string; text?: string; refusal?: string }>;
  }>;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    input_tokens_details?: { cached_tokens?: number } | null;
  } | null;
}

/** One streamed Responses-API event; the terminal ones carry the full response. */
interface ResponsesEvent {
  type: string;
  response?: ResponsesResponse;
  message?: string;
  /** Text piece on `response.output_text.delta`. */
  delta?: string;
}

/** One streamed chat-completion chunk (the fields we read). */
interface ChatChunk {
  model?: string;
  choices?: Array<{
    index?: number;
    finish_reason?: string | null;
    delta?: {
      content?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
  }>;
  usage?: ChatCreateResponse['usage'];
}

/**
 * Output-token limits for models that reject a larger `max_tokens` (HTTP 400).
 * The runner escalates the budget after a truncation; clamping keeps that
 * retry valid on these models. Unlisted models are sent the budget as is.
 */
const OPENAI_MAX_OUTPUT_TOKENS: ReadonlyArray<[RegExp, number]> = [
  [/^gpt-4o/, 16_384],
  [/^gpt-4\.1/, 32_768],
];

function clampMaxTokens(model: string, maxTokens: number): number {
  const limit = OPENAI_MAX_OUTPUT_TOKENS.find(([re]) => re.test(model))?.[1];
  return limit === undefined ? maxTokens : Math.min(maxTokens, limit);
}

// Narrowed request/response surface — structurally compatible with the SDK's
// far wider unions, but small enough for test fakes to satisfy.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ChatCreateParams = Record<string, any>;
interface ChatCreateRequestOpts {
  signal?: AbortSignal;
}
interface ChatCreateResponse {
  model: string;
  choices: Array<{
    finish_reason: string | null;
    message: {
      content: string | null;
      tool_calls?: Array<{
        id: string;
        type: 'function';
        function: { name: string; arguments: string };
      }> | null;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number } | null;
  } | null;
}

export interface OpenAiClientOptions {
  /** OpenAI API key. Falls back to OPENAI_API_KEY env var. */
  apiKey?: string;
  /** Pre-built SDK client (or a test fake). When supplied, `apiKey` is ignored. */
  client?: OpenAiLike;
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
 * OpenAI adapter implementing the provider-neutral `LlmClientLike` contract,
 * so the SkillRunner / orchestrator stay provider-blind. Mirrors `LlmClient`
 * (Anthropic): lazy SDK construction, a single audited `call()`, cost + latency
 * + usage normalization.
 *
 * Structured output uses OpenAI **strict function calling**: the synthetic
 * `submit` tool's JSON Schema is conformed via `openaiStrictify` and sent with
 * `strict: true`, and `tool_choice` forces that function — the OpenAI analog of
 * Anthropic's forced `submit` tool.
 */
export class OpenAiClient {
  private client: OpenAiLike | null;
  private readonly explicitApiKey: string | undefined;
  private readonly defaultModel: string;
  private readonly defaultMaxTokens: number;

  constructor(opts: OpenAiClientOptions = {}) {
    this.client = opts.client ?? null;
    this.explicitApiKey = opts.apiKey;
    this.defaultModel = opts.defaultModel ?? DEFAULT_OPENAI_MODEL;
    this.defaultMaxTokens = opts.defaultMaxTokens ?? DEFAULT_MAX_TOKENS;
    this.apiKeyEnv = opts.apiKeyEnv;
    this.fetch = opts.fetch;
    this.maxRetries = opts.maxRetries;
  }

  private readonly apiKeyEnv: string | undefined;
  private readonly fetch: ProviderFetch | undefined;
  private readonly maxRetries: number | undefined;

  private resolveClient(): OpenAiLike {
    if (this.client !== null) return this.client;
    const apiKey = this.explicitApiKey ?? readOpenAiApiKey();
    if (apiKey === undefined || apiKey.trim().length === 0) {
      throw new LlmError({
        code: 'qaira.llm.api_key_missing',
        message:
          'OPENAI_API_KEY is not set (llm.provider is "openai").\n' +
          'Get one at https://platform.openai.com/api-keys, then:\n' +
          '  export OPENAI_API_KEY=sk-…\n' +
          '`qaira doctor` will confirm the key is reachable.',
      });
    }
    const sdk = new OpenAI({
      apiKey,
      ...(this.fetch !== undefined ? { fetch: this.fetch as never } : {}),
      ...(this.maxRetries !== undefined ? { maxRetries: this.maxRetries } : {}),
    });
    this.client = sdk as unknown as OpenAiLike;
    return this.client;
  }

  async call(opts: LlmCallOptions): Promise<LlmCallResult> {
    const client = this.resolveClient();
    const model = opts.model ?? this.defaultModel;
    if (usesResponsesApi(model)) return this.callResponses(client, model, opts);

    const params: ChatCreateParams = {
      model,
      max_tokens: clampMaxTokens(model, opts.maxTokens ?? this.defaultMaxTokens),
      // Stream so a long generation isn't bounded by a whole-call limit (live
      // test H1); usage arrives in a final chunk only when asked for.
      stream: true,
      stream_options: { include_usage: true },
      // OpenAI carries the system prompt as a leading system-role message.
      messages: [{ role: 'system', content: opts.systemPrompt }, ...chatMessages(opts)],
    };
    if (opts.temperature !== undefined) params['temperature'] = opts.temperature;

    if (opts.tools && opts.tools.length > 0) {
      params['tools'] = opts.tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          ...openaiFunctionSchema(t.input_schema),
        },
      }));
    }
    if (opts.toolChoice !== undefined) {
      params['tool_choice'] = mapToolChoice(opts.toolChoice);
    }

    const reqOpts: ChatCreateRequestOpts = {};
    if (opts.signal !== undefined) reqOpts.signal = opts.signal;

    const start = Date.now();
    let response: ChatCreateResponse;
    try {
      const result = await client.chat.completions.create(params, reqOpts);
      response = isChunkStream(result)
        ? await collectStream(result, opts.onActivity, opts.onText)
        : result;
    } catch (err) {
      // A rejected key becomes one plain message, not the SDK's raw text (defect 20).
      throw toProviderError(err, 'openai', this.apiKeyEnv);
    }
    const latencyMs = Date.now() - start;

    return mapResponse(response, latencyMs);
  }

  /**
   * GPT-5 and later: the Responses API, streamed. The same strict `submit`
   * function is forced; reasoning models take no `temperature`, and responses
   * are not stored on OpenAI's side (`store: false`).
   */
  private async callResponses(
    client: OpenAiLike,
    model: string,
    opts: LlmCallOptions,
  ): Promise<LlmCallResult> {
    if (client.responses === undefined) {
      throw new LlmError({
        code: 'qaira.llm.responses_api_unavailable',
        message: `OpenAI model "${model}" needs the Responses API, which this client does not provide.`,
      });
    }
    const params: ChatCreateParams = {
      model,
      instructions: opts.systemPrompt,
      input: responsesInput(opts),
      max_output_tokens: Math.min(
        opts.maxTokens ?? this.defaultMaxTokens,
        RESPONSES_MAX_OUTPUT_TOKENS,
      ),
      store: false,
      stream: true,
    };
    if (opts.tools && opts.tools.length > 0) {
      params['tools'] = opts.tools.map((t) => ({
        type: 'function',
        name: t.name,
        description: t.description,
        ...openaiFunctionSchema(t.input_schema),
      }));
    }
    if (opts.toolChoice !== undefined) {
      const choice = opts.toolChoice;
      params['tool_choice'] =
        choice.type === 'tool'
          ? { type: 'function', name: choice.name }
          : choice.type === 'any'
            ? 'required'
            : 'auto';
    }

    const reqOpts: ChatCreateRequestOpts = {};
    if (opts.signal !== undefined) reqOpts.signal = opts.signal;

    const start = Date.now();
    let response: ResponsesResponse;
    try {
      const result = await client.responses.create(params, reqOpts);
      response = isEventStream(result)
        ? await collectResponse(result, opts.onActivity, opts.onText)
        : result;
    } catch (err) {
      throw toProviderError(err, 'openai', this.apiKeyEnv);
    }
    return mapResponsesResponse(response, Date.now() - start);
  }
}

/**
 * The Responses `input`: one user turn, or the whole conversation as input
 * items. Assistant turns are rebuilt from the neutral parts, without output
 * item ids or reasoning items: with `store: false` OpenAI keeps neither, and
 * an id it does not know is rejected.
 */
function responsesInput(opts: LlmCallOptions): Array<Record<string, unknown>> {
  if (opts.messages === undefined) return [{ role: 'user', content: responsesUserContent(opts) }];
  const items: Array<Record<string, unknown>> = [];
  for (const m of opts.messages) {
    if (m.role === 'assistant') {
      const text = textOf(m.content);
      if (text.length > 0) {
        items.push({ role: 'assistant', content: [{ type: 'output_text', text }] });
      }
      for (const p of m.content) {
        if (p.type === 'tool_call') {
          items.push({
            type: 'function_call',
            call_id: p.id,
            name: p.name,
            arguments: JSON.stringify(p.input ?? {}),
          });
        }
      }
      continue;
    }
    const userParts: Array<Record<string, unknown>> = [];
    for (const p of toolResultsFirst(m.content)) {
      if (p.type === 'tool_result') {
        items.push({ type: 'function_call_output', call_id: p.toolCallId, output: p.content });
      } else if (p.type === 'text') {
        userParts.push({ type: 'input_text', text: p.text });
      } else if (p.type === 'image') {
        if (p.image.label !== undefined)
          userParts.push({ type: 'input_text', text: p.image.label });
        userParts.push({
          type: 'input_image',
          image_url: `data:${p.image.mediaType};base64,${p.image.data}`,
          detail: 'high',
        });
      }
    }
    if (userParts.length > 0) items.push({ role: 'user', content: userParts });
  }
  return items;
}

/**
 * Chat Completions messages after the system message: one user turn, or the
 * conversation (tool results become `tool` role messages).
 */
function chatMessages(opts: LlmCallOptions): Array<Record<string, unknown>> {
  if (opts.messages === undefined) return [{ role: 'user', content: openaiUserContent(opts) }];
  const out: Array<Record<string, unknown>> = [];
  for (const m of opts.messages) {
    if (m.role === 'assistant') {
      const calls = m.content.filter(
        (p): p is Extract<LlmContentPart, { type: 'tool_call' }> => p.type === 'tool_call',
      );
      const text = textOf(m.content);
      out.push({
        role: 'assistant',
        content: text.length > 0 ? text : null,
        ...(calls.length > 0
          ? {
              tool_calls: calls.map((c) => ({
                id: c.id,
                type: 'function',
                function: { name: c.name, arguments: JSON.stringify(c.input ?? {}) },
              })),
            }
          : {}),
      });
      continue;
    }
    const userParts: Array<Record<string, unknown>> = [];
    for (const p of toolResultsFirst(m.content)) {
      if (p.type === 'tool_result') {
        out.push({ role: 'tool', tool_call_id: p.toolCallId, content: p.content });
      } else if (p.type === 'text') {
        userParts.push({ type: 'text', text: p.text });
      } else if (p.type === 'image') {
        if (p.image.label !== undefined) userParts.push({ type: 'text', text: p.image.label });
        userParts.push({
          type: 'image_url',
          image_url: { url: `data:${p.image.mediaType};base64,${p.image.data}`, detail: 'high' },
        });
      }
    }
    if (userParts.length > 0) out.push({ role: 'user', content: userParts });
  }
  return out;
}

function textOf(parts: readonly LlmContentPart[]): string {
  return parts
    .filter((p): p is Extract<LlmContentPart, { type: 'text' }> => p.type === 'text')
    .map((p) => p.text)
    .join('');
}

/** The user turn for the Responses API: text, then each image's label and data URL. */
function responsesUserContent(opts: LlmCallOptions): Array<Record<string, unknown>> {
  const parts: Array<Record<string, unknown>> = [{ type: 'input_text', text: opts.userPrompt }];
  for (const img of opts.images ?? []) {
    if (img.label !== undefined) parts.push({ type: 'input_text', text: img.label });
    parts.push({
      type: 'input_image',
      image_url: `data:${img.mediaType};base64,${img.data}`,
      detail: 'high',
    });
  }
  return parts;
}

function isEventStream(
  value: ResponsesResponse | AsyncIterable<ResponsesEvent>,
): value is AsyncIterable<ResponsesEvent> {
  return (
    typeof (value as Partial<AsyncIterable<ResponsesEvent>>)[Symbol.asyncIterator] === 'function'
  );
}

/** Read a Responses stream to its terminal event, which carries the whole response. */
async function collectResponse(
  stream: AsyncIterable<ResponsesEvent>,
  onActivity: (() => void) | undefined,
  onText?: (delta: string) => void,
): Promise<ResponsesResponse> {
  let final: ResponsesResponse | undefined;
  for await (const event of stream) {
    onActivity?.();
    if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
      onText?.(event.delta);
    }
    if (
      (event.type === 'response.completed' ||
        event.type === 'response.incomplete' ||
        event.type === 'response.failed') &&
      event.response !== undefined
    ) {
      final = event.response;
    }
    if (event.type === 'error') {
      throw new LlmError({
        code: 'qaira.llm.provider_stream_error',
        message: `OpenAI stream error: ${event.message ?? 'unknown error'}`,
      });
    }
  }
  if (final === undefined) {
    throw new LlmError({
      code: 'qaira.llm.provider_stream_error',
      message: 'The OpenAI stream ended without a final response.',
    });
  }
  return final;
}

/** A Responses-API response → the provider-neutral call result. */
export function mapResponsesResponse(
  response: ResponsesResponse,
  latencyMs: number,
): LlmCallResult {
  let output = '';
  let refusal = false;
  const toolCalls: ToolCall[] = [];
  for (const item of response.output) {
    if (item.type === 'message') {
      for (const part of item.content ?? []) {
        if (part.type === 'output_text' && part.text !== undefined) output += part.text;
        if (part.type === 'refusal') refusal = true;
      }
    } else if (item.type === 'function_call' && item.name !== undefined) {
      toolCalls.push({
        id: item.call_id ?? item.id ?? '',
        name: item.name,
        input: parseArguments(item.arguments ?? '', item.name),
      });
    }
  }
  const inputTokens = response.usage?.input_tokens ?? 0;
  const cachedTokens = response.usage?.input_tokens_details?.cached_tokens ?? 0;
  const usage: LlmUsage = {
    // input_tokens includes cached tokens, billed at the cache-read rate.
    inputTokens: Math.max(0, inputTokens - cachedTokens),
    outputTokens: response.usage?.output_tokens ?? 0,
  };
  if (cachedTokens > 0) usage.cacheReadTokens = cachedTokens;
  const stopReason =
    response.status === 'incomplete'
      ? response.incomplete_details?.reason === 'max_output_tokens'
        ? 'max_tokens'
        : (response.incomplete_details?.reason ?? 'incomplete')
      : refusal
        ? 'refusal'
        : toolCalls.length > 0
          ? 'tool_use'
          : 'end_turn';
  return {
    output,
    toolCalls,
    usage,
    model: response.model,
    latencyMs,
    costUsdCents: computeCostUsdCents(response.model, usage),
    stopReason,
    assistantMessage: assistantMessageFrom(output, toolCalls),
  };
}

/**
 * A plain string for text-only calls (unchanged wire format); otherwise the
 * prompt text followed by each image's label and an `image_url` data URL.
 * `detail: 'high'` because UI diffs hinge on small details; Qaira bounds the
 * image size beforehand, so the token cost stays predictable.
 */
function openaiUserContent(opts: LlmCallOptions): string | Array<Record<string, unknown>> {
  if (opts.images === undefined || opts.images.length === 0) return opts.userPrompt;
  const parts: Array<Record<string, unknown>> = [{ type: 'text', text: opts.userPrompt }];
  for (const img of opts.images) {
    if (img.label !== undefined) parts.push({ type: 'text', text: img.label });
    parts.push({
      type: 'image_url',
      image_url: { url: `data:${img.mediaType};base64,${img.data}`, detail: 'high' },
    });
  }
  return parts;
}

function isChunkStream(
  value: ChatCreateResponse | AsyncIterable<ChatChunk>,
): value is AsyncIterable<ChatChunk> {
  return typeof (value as Partial<AsyncIterable<ChatChunk>>)[Symbol.asyncIterator] === 'function';
}

/**
 * Assemble streamed chunks into the complete response `mapResponse` reads:
 * content and each tool call's argument pieces are concatenated in order,
 * the finish reason and model kept, and usage taken from the final chunk.
 */
async function collectStream(
  stream: AsyncIterable<ChatChunk>,
  onActivity: (() => void) | undefined,
  onText?: (delta: string) => void,
): Promise<ChatCreateResponse> {
  let model = '';
  let content = '';
  let finishReason: string | null = null;
  let usage: ChatCreateResponse['usage'] = null;
  const calls = new Map<number, { id: string; name: string; arguments: string }>();
  for await (const chunk of stream) {
    onActivity?.();
    if (chunk.model !== undefined && chunk.model !== '') model = chunk.model;
    if (chunk.usage != null) usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (choice === undefined) continue;
    if (choice.finish_reason != null) finishReason = choice.finish_reason;
    if (typeof choice.delta?.content === 'string') {
      content += choice.delta.content;
      onText?.(choice.delta.content);
    }
    for (const tc of choice.delta?.tool_calls ?? []) {
      const index = tc.index ?? 0;
      const call = calls.get(index) ?? { id: '', name: '', arguments: '' };
      if (tc.id !== undefined) call.id = tc.id;
      if (tc.function?.name !== undefined) call.name += tc.function.name;
      if (tc.function?.arguments !== undefined) call.arguments += tc.function.arguments;
      calls.set(index, call);
    }
  }
  const toolCalls = [...calls.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, c]) => ({
      id: c.id,
      type: 'function' as const,
      function: { name: c.name, arguments: c.arguments },
    }));
  return {
    model,
    choices: [
      {
        finish_reason: finishReason,
        message: { content: content === '' ? null : content, tool_calls: toolCalls },
      },
    ],
    usage,
  };
}

function mapToolChoice(
  choice: NonNullable<LlmCallOptions['toolChoice']>,
): 'auto' | 'required' | { type: 'function'; function: { name: string } } {
  switch (choice.type) {
    case 'auto':
      return 'auto';
    case 'any':
      return 'required';
    case 'tool':
      return { type: 'function', function: { name: choice.name } };
  }
}

/** OpenAI finish_reason → the normalized stopReason the SkillRunner expects. */
function mapFinishReason(reason: string | null): string | null {
  switch (reason) {
    case 'stop':
      return 'end_turn';
    case 'tool_calls':
    case 'function_call':
      return 'tool_use';
    case 'length':
      return 'max_tokens';
    default:
      return reason;
  }
}

export function mapResponse(response: ChatCreateResponse, latencyMs: number): LlmCallResult {
  const choice = response.choices[0];
  const message = choice?.message;

  const output = message?.content ?? '';

  const toolCalls: ToolCall[] = (message?.tool_calls ?? []).map((tc) => ({
    id: tc.id,
    name: tc.function.name,
    // OpenAI returns function arguments as a JSON STRING — parse to match the
    // parsed-object shape Anthropic's tool_use blocks give us. A malformed
    // payload surfaces as an LlmError rather than a silent {}.
    input: parseArguments(tc.function.arguments, tc.function.name),
  }));

  const promptTokens = response.usage?.prompt_tokens ?? 0;
  const cachedTokens = response.usage?.prompt_tokens_details?.cached_tokens ?? 0;
  const usage: LlmUsage = {
    // OpenAI's prompt_tokens INCLUDES cached tokens; bill the uncached portion
    // at the input rate and the cached portion at the cache-read rate.
    inputTokens: Math.max(0, promptTokens - cachedTokens),
    outputTokens: response.usage?.completion_tokens ?? 0,
  };
  if (cachedTokens > 0) usage.cacheReadTokens = cachedTokens;

  return {
    output,
    toolCalls,
    usage,
    model: response.model,
    latencyMs,
    costUsdCents: computeCostUsdCents(response.model, usage),
    stopReason: mapFinishReason(choice?.finish_reason ?? null),
    assistantMessage: assistantMessageFrom(output, toolCalls),
  };
}

function parseArguments(raw: string, toolName: string): unknown {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new LlmError({
      code: 'qaira.llm.malformed_tool_arguments',
      message: `OpenAI returned non-JSON arguments for tool "${toolName}".`,
      cause: err,
    });
  }
  // OpenAI strict mode requires every property to be present, so optional
  // fields come back as explicit `null` (openaiStrictify made them nullable).
  // Our Zod output schemas model optional as `T | undefined`, which rejects
  // `null`. Drop null-valued keys recursively so an optional field reads as
  // absent — restoring the parsed shape Anthropic's tool_use already yields.
  return stripNulls(parsed);
}

/** Recursively remove object keys whose value is exactly `null`. */
function stripNulls(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripNulls);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === null) continue;
      out[k] = stripNulls(v);
    }
    return out;
  }
  return value;
}
