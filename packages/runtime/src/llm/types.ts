/**
 * A tool definition passed to the LLM. Mirrors Anthropic's tool-use schema.
 * `input_schema` is JSON Schema (we generate it from a Zod schema upstream
 * via zod-to-json-schema in the SkillRunner — W2-T3).
 */
export interface ToolDef {
  name: string;
  description: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  input_schema: Record<string, any>;
}

/**
 * Tool-choice directive sent to the model. The "tool" form forces the model
 * to invoke a specific tool — used by the synthetic `submit` tool pattern
 * that turns the LLM call into a structured-output call.
 */
export type ToolChoice = { type: 'auto' } | { type: 'any' } | { type: 'tool'; name: string };

/**
 * A tool invocation parsed from the model's response.
 */
export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
}

/**
 * Token usage for a single LLM call. Cache fields are present only when
 * prompt caching is in use (Anthropic returns them as 0 or omitted).
 */
export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/**
 * An image sent to the model alongside the user prompt. Providers receive it
 * as a native content block (Anthropic `image`, OpenAI `image_url` data URL),
 * preceded by `label` as text so the prompt can refer to it.
 */
export interface LlmImage {
  /** Short text placed immediately before the image, e.g. "[Image 1: baseline]". */
  label?: string;
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  /** Base64-encoded bytes (no `data:` prefix). */
  data: string;
  /** Pixel dimensions, when known — recorded in the audit log. */
  width?: number;
  height?: number;
}

/**
 * One part of a conversation message (agent sessions, Qaira 0.2). Tool calls
 * appear in assistant messages; tool results in the user message that follows.
 */
export type LlmContentPart =
  | { type: 'text'; text: string }
  | { type: 'image'; image: LlmImage }
  | { type: 'tool_call'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; toolCallId: string; content: string; isError?: boolean };

/**
 * A turn in a multi-turn conversation. `providerData` carries the provider's own
 * representation of an assistant turn (Anthropic content blocks, OpenAI
 * Responses output items such as reasoning), so the same client can replay it
 * exactly on the next call; clients ignore data from another provider and build
 * the turn from `content` instead.
 */
export interface LlmMessage {
  role: 'user' | 'assistant';
  content: LlmContentPart[];
  providerData?: { provider: string; items: unknown[] };
}

export interface LlmCallOptions {
  systemPrompt: string;
  /** The user turn of a single-shot call. Ignored when `messages` is set. */
  userPrompt: string;
  /**
   * A whole conversation, oldest first, ending with a user message (agent
   * sessions). When set it replaces `userPrompt` and `images`.
   */
  messages?: readonly LlmMessage[];
  /** Called with each streamed piece of assistant text, for live display. */
  onText?: (delta: string) => void;
  /**
   * Ask the provider to cache the stable prefix (system prompt, tools, earlier
   * turns). Anthropic honours it with cache breakpoints; OpenAI caches
   * automatically and ignores it.
   */
  cache?: boolean;
  /** Images sent after the user prompt, in order. Omit for a text-only call. */
  images?: readonly LlmImage[];
  /** Override the constructor default. */
  model?: string;
  tools?: ToolDef[];
  toolChoice?: ToolChoice;
  maxTokens?: number;
  /** Sampling temperature; 0 for deterministic, 1 for max creativity. */
  temperature?: number;
  signal?: AbortSignal;
  /**
   * Called whenever the provider sends data (each streamed event). The
   * runner's idle timeout resets on it, so a long generation that keeps
   * streaming is not cut off. Clients that don't stream never call it.
   */
  onActivity?: () => void;
}

export interface LlmCallResult {
  /** Concatenated text content blocks from the response. Empty if the model only emitted tool_use. */
  output: string;
  toolCalls: ToolCall[];
  usage: LlmUsage;
  /** The model id that actually answered (echoed back from the SDK). */
  model: string;
  /** Wall-clock latency in ms from request send to response received. */
  latencyMs: number;
  /** Computed cost in USD cents (rounded up; see cost.ts). */
  costUsdCents: number;
  /** Stop reason from the SDK (e.g. "end_turn", "tool_use", "max_tokens"). */
  stopReason: string | null;
  /**
   * The model's turn as a conversation message, ready to append before the
   * next call (with `providerData` for exact replay). Set by every client.
   */
  assistantMessage?: LlmMessage;
}

/**
 * Minimal contract any LLM caller satisfies. Both `LlmClient` (production)
 * and `MockLlmClient` (test-helpers) implement this, so callers (the
 * SkillRunner in W2-T3, the orchestrator in W3-T1) can depend on the
 * interface and tests can swap a mock in seamlessly.
 */
export interface LlmClientLike {
  call(opts: LlmCallOptions): Promise<LlmCallResult>;
}
