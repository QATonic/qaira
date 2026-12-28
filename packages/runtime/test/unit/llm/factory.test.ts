import { describe, expect, it } from 'vitest';
import { LlmClient } from '../../../src/llm/client.js';
import { createLlmClient, defaultModelFor } from '../../../src/llm/factory.js';
import { OpenAiClient } from '../../../src/llm/openai-client.js';
import type { LlmCallOptions, LlmCallResult, LlmClientLike } from '../../../src/llm/types.js';

describe('createLlmClient', () => {
  it('defaults to an Anthropic LlmClient', () => {
    expect(createLlmClient()).toBeInstanceOf(LlmClient);
    expect(createLlmClient({ provider: 'anthropic' })).toBeInstanceOf(LlmClient);
  });

  it('returns an OpenAiClient when provider is openai', () => {
    expect(createLlmClient({ provider: 'openai' })).toBeInstanceOf(OpenAiClient);
  });

  it('returns an injected client as-is (test seam, provider-agnostic)', () => {
    const fake: LlmClientLike = {
      call: async (_opts: LlmCallOptions): Promise<LlmCallResult> => ({
        output: '',
        toolCalls: [],
        usage: { inputTokens: 0, outputTokens: 0 },
        model: 'fake',
        latencyMs: 0,
        costUsdCents: 0,
        stopReason: 'end_turn',
      }),
    };
    expect(createLlmClient({ provider: 'openai', client: fake })).toBe(fake);
    expect(createLlmClient({ provider: 'anthropic', client: fake })).toBe(fake);
  });

  it('resolves the provider default model', () => {
    expect(defaultModelFor('anthropic')).toMatch(/^claude-/);
    expect(defaultModelFor('openai')).toMatch(/^gpt-/);
  });
});
