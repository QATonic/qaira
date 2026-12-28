import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { LlmClientLike } from '@qaira/runtime';

const { factory, readKey } = vi.hoisted(() => ({ factory: vi.fn(), readKey: vi.fn() }));
vi.mock('@qaira/runtime', () => ({ createLlmClient: factory, readProviderApiKey: readKey }));

import { resolveLlmClient } from '../../src/llm.js';

const created = {} as LlmClientLike;

beforeEach(() => {
  factory.mockReset();
  factory.mockReturnValue(created);
  readKey.mockReset();
  readKey.mockReturnValue(undefined);
});

describe('resolveLlmClient', () => {
  it('returns an injected client without invoking the factory', () => {
    const injected = {} as LlmClientLike;
    expect(resolveLlmClient(injected, { provider: 'openai', model: 'gpt-test' })).toBe(injected);
    expect(factory).not.toHaveBeenCalled();
  });

  it('uses empty defaults when no LLM config is supplied', () => {
    expect(resolveLlmClient(undefined, undefined)).toBe(created);
    expect(factory).toHaveBeenCalledWith({});
  });

  it('forwards configured provider and model to the runtime factory', () => {
    expect(resolveLlmClient(undefined, { provider: 'openai', model: 'gpt-test' })).toBe(created);
    expect(factory).toHaveBeenCalledWith({ provider: 'openai', model: 'gpt-test' });
  });

  // Defect 4: the client reads the key the way `qaira doctor` does, so
  // `llm.apiKeyEnv` is honoured.
  it('passes the key from llm.apiKeyEnv to the runtime factory', () => {
    readKey.mockImplementation((_provider: string, env?: string) =>
      env === 'MY_KEY' ? 'sk-from-my-key' : undefined,
    );
    resolveLlmClient(undefined, { provider: 'anthropic', apiKeyEnv: 'MY_KEY' });
    expect(readKey).toHaveBeenCalledWith('anthropic', 'MY_KEY');
    expect(factory).toHaveBeenCalledWith({
      provider: 'anthropic',
      apiKey: 'sk-from-my-key',
      // Defect 20: named in the "key rejected" message.
      apiKeyEnv: 'MY_KEY',
    });
  });
});
