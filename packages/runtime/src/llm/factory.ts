import { DEFAULT_LLM_MODEL, LlmClient } from './client.js';
import { DEFAULT_OPENAI_MODEL, OpenAiClient } from './openai-client.js';
import type { LlmClientLike } from './types.js';

export type LlmProvider = 'anthropic' | 'openai';

export interface CreateLlmClientOptions {
  /** Which provider to use. Defaults to 'anthropic' (unchanged behavior). */
  provider?: LlmProvider;
  /** Explicit API key. Falls back to the provider's env var. */
  apiKey?: string;
  /** The variable the key came from (`llm.apiKeyEnv`), named in auth error messages. */
  apiKeyEnv?: string;
  /**
   * Explicit model id. When omitted, the provider's default is used
   * (claude-sonnet-5-5 / gpt-6.1-sol).
   */
  model?: string;
  /**
   * Pre-built client / test fake. When supplied it is returned as-is — useful
   * for tests that inject a `MockLlmClient` or a fake SDK regardless of provider.
   */
  client?: LlmClientLike;
}

/** The default model id for a provider when none is configured. */
export function defaultModelFor(provider: LlmProvider): string {
  return provider === 'openai' ? DEFAULT_OPENAI_MODEL : DEFAULT_LLM_MODEL;
}

/**
 * Build the LLM client for the configured provider. Keeps the rest of the
 * runtime provider-blind: callers depend only on `LlmClientLike`.
 *
 * Resolution: an injected `client` wins (tests); otherwise provider →
 * concrete client with the resolved default model. The provider's own key
 * env var is read lazily on first `call()`, so commands that never touch the
 * LLM still boot without any key set.
 */
export function createLlmClient(opts: CreateLlmClientOptions = {}): LlmClientLike {
  if (opts.client !== undefined) return opts.client;

  const provider: LlmProvider = opts.provider ?? 'anthropic';
  const defaultModel = opts.model ?? defaultModelFor(provider);

  // Build options without an explicit `apiKey: undefined` — exactOptional-
  // PropertyTypes forbids passing undefined for an optional field.
  const clientOpts = {
    defaultModel,
    ...(opts.apiKey !== undefined ? { apiKey: opts.apiKey } : {}),
    ...(opts.apiKeyEnv !== undefined ? { apiKeyEnv: opts.apiKeyEnv } : {}),
  };

  return provider === 'openai' ? new OpenAiClient(clientOpts) : new LlmClient(clientOpts);
}
