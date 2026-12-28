import { describe, expect, it, vi } from 'vitest';
import { type AnthropicLike, LlmClient, type LlmCallOptions } from '../../../src/llm/client.js';

interface RecordedCall {
  params: Record<string, any>;
  signal?: AbortSignal;
}

interface FakeResponse {
  id?: string;
  model?: string;
  stop_reason?: string | null;
  content?: Array<
    { type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: unknown }
  >;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number | null;
    cache_creation_input_tokens?: number | null;
  };
}

function fakeClient(
  responseOrFn: FakeResponse | ((params: unknown) => FakeResponse | Promise<FakeResponse>),
): { client: AnthropicLike; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const client: AnthropicLike = {
    messages: {
      create: vi.fn(async (params: any, opts?: { signal?: AbortSignal }) => {
        const recorded: RecordedCall = { params };
        if (opts?.signal !== undefined) recorded.signal = opts.signal;
        calls.push(recorded);
        const r = typeof responseOrFn === 'function' ? await responseOrFn(params) : responseOrFn;
        return {
          id: r.id ?? 'msg_test',
          model: r.model ?? 'claude-sonnet-4-7',
          stop_reason: r.stop_reason ?? 'end_turn',
          content: r.content ?? [],
          usage: {
            input_tokens: r.usage?.input_tokens ?? 0,
            output_tokens: r.usage?.output_tokens ?? 0,
            cache_read_input_tokens: r.usage?.cache_read_input_tokens ?? null,
            cache_creation_input_tokens: r.usage?.cache_creation_input_tokens ?? null,
          },
        } as any;
      }),
    },
  };
  return { client, calls };
}

const baseOpts: LlmCallOptions = {
  systemPrompt: 'You are a senior QA engineer.',
  userPrompt: 'Generate a DesignSpec for signup.',
};

describe('LlmClient.call — request composition', () => {
  it('uses defaultModel from constructor when opts.model is omitted', async () => {
    const { client, calls } = fakeClient({ content: [{ type: 'text', text: 'ok' }] });
    const llm = new LlmClient({ client, defaultModel: 'claude-sonnet-4-7' });
    await llm.call(baseOpts);
    expect(calls[0]?.params.model).toBe('claude-sonnet-4-7');
  });

  it('opts.model overrides the default', async () => {
    const { client, calls } = fakeClient({ content: [{ type: 'text', text: 'ok' }] });
    const llm = new LlmClient({ client, defaultModel: 'claude-sonnet-4-7' });
    await llm.call({ ...baseOpts, model: 'claude-opus-4-7' });
    expect(calls[0]?.params.model).toBe('claude-opus-4-7');
  });

  it('passes systemPrompt as `system` and userPrompt in messages[0].content', async () => {
    const { client, calls } = fakeClient({ content: [{ type: 'text', text: 'ok' }] });
    const llm = new LlmClient({ client });
    await llm.call(baseOpts);
    expect(calls[0]?.params.system).toBe(baseOpts.systemPrompt);
    expect(calls[0]?.params.messages).toEqual([{ role: 'user', content: baseOpts.userPrompt }]);
  });

  it('omits temperature when not supplied', async () => {
    const { client, calls } = fakeClient({ content: [{ type: 'text', text: 'ok' }] });
    const llm = new LlmClient({ client });
    await llm.call(baseOpts);
    expect(calls[0]?.params).not.toHaveProperty('temperature');
  });

  it('passes temperature when supplied (including 0) to a model that accepts it', async () => {
    const { client, calls } = fakeClient({ content: [{ type: 'text', text: 'ok' }] });
    const llm = new LlmClient({ client, defaultModel: 'claude-sonnet-4-6' });
    await llm.call({ ...baseOpts, temperature: 0 });
    expect(calls[0]?.params.temperature).toBe(0);
  });

  it('passes tools and a forced tool_choice to a model that accepts it', async () => {
    const { client, calls } = fakeClient({ content: [{ type: 'text', text: 'ok' }] });
    const llm = new LlmClient({ client, defaultModel: 'claude-sonnet-4-6' });
    await llm.call({
      ...baseOpts,
      tools: [
        {
          name: 'submit',
          description: 'Submit DesignSpec',
          input_schema: { type: 'object' },
        },
      ],
      toolChoice: { type: 'tool', name: 'submit' },
    });
    expect(calls[0]?.params.tools).toHaveLength(1);
    expect(calls[0]?.params.tool_choice).toEqual({ type: 'tool', name: 'submit' });
  });

  it('omits tools key entirely when empty array supplied', async () => {
    const { client, calls } = fakeClient({ content: [{ type: 'text', text: 'ok' }] });
    const llm = new LlmClient({ client });
    await llm.call({ ...baseOpts, tools: [] });
    expect(calls[0]?.params).not.toHaveProperty('tools');
  });

  it('uses default max_tokens (4096) when not supplied', async () => {
    const { client, calls } = fakeClient({ content: [{ type: 'text', text: 'ok' }] });
    const llm = new LlmClient({ client });
    await llm.call(baseOpts);
    expect(calls[0]?.params.max_tokens).toBe(4096);
  });

  it('respects per-call maxTokens override', async () => {
    const { client, calls } = fakeClient({ content: [{ type: 'text', text: 'ok' }] });
    const llm = new LlmClient({ client });
    await llm.call({ ...baseOpts, maxTokens: 1024 });
    expect(calls[0]?.params.max_tokens).toBe(1024);
  });
});

describe('LlmClient.call — response mapping', () => {
  it('concatenates multiple text blocks into output', async () => {
    const { client } = fakeClient({
      content: [
        { type: 'text', text: 'Hello, ' },
        { type: 'text', text: 'world.' },
      ],
    });
    const llm = new LlmClient({ client });
    const r = await llm.call(baseOpts);
    expect(r.output).toBe('Hello, world.');
  });

  it('extracts tool_use blocks into toolCalls (typed input)', async () => {
    const { client } = fakeClient({
      content: [
        {
          type: 'tool_use',
          id: 'toolu_01A',
          name: 'submit',
          input: { foo: 'bar', n: 42 },
        },
      ],
    });
    const llm = new LlmClient({ client });
    const r = await llm.call(baseOpts);
    expect(r.toolCalls).toEqual([
      { id: 'toolu_01A', name: 'submit', input: { foo: 'bar', n: 42 } },
    ]);
  });

  it('handles a response with both text and tool_use blocks', async () => {
    const { client } = fakeClient({
      content: [
        { type: 'text', text: 'Submitting...' },
        { type: 'tool_use', id: 't1', name: 'submit', input: { ok: true } },
      ],
    });
    const llm = new LlmClient({ client });
    const r = await llm.call(baseOpts);
    expect(r.output).toBe('Submitting...');
    expect(r.toolCalls).toHaveLength(1);
  });

  it('maps usage tokens (camelCase) and computes cost', async () => {
    const { client } = fakeClient({
      model: 'claude-sonnet-4-7',
      content: [{ type: 'text', text: 'ok' }],
      usage: { input_tokens: 1000, output_tokens: 500 },
    });
    const llm = new LlmClient({ client });
    const r = await llm.call(baseOpts);
    expect(r.usage).toEqual({ inputTokens: 1000, outputTokens: 500 });
    // claude-sonnet-4-7 has no pricing row: billed at the default (Sonnet 5.5).
    // 1000 input @ $2/MTok = 0.2 cents; 500 output @ $10/MTok = 0.5 cents -> ceil 1
    expect(r.costUsdCents).toBe(1);
  });

  it('includes cacheReadTokens / cacheWriteTokens when SDK reports them', async () => {
    const { client } = fakeClient({
      content: [{ type: 'text', text: 'ok' }],
      usage: {
        input_tokens: 100,
        output_tokens: 50,
        cache_read_input_tokens: 1000,
        cache_creation_input_tokens: 500,
      },
    });
    const llm = new LlmClient({ client });
    const r = await llm.call(baseOpts);
    expect(r.usage.cacheReadTokens).toBe(1000);
    expect(r.usage.cacheWriteTokens).toBe(500);
  });

  it('omits cache fields when SDK reports null/0/missing', async () => {
    const { client } = fakeClient({
      content: [{ type: 'text', text: 'ok' }],
      usage: {
        input_tokens: 100,
        output_tokens: 50,
        cache_read_input_tokens: null,
        cache_creation_input_tokens: 0,
      },
    });
    const llm = new LlmClient({ client });
    const r = await llm.call(baseOpts);
    expect(r.usage.cacheReadTokens).toBeUndefined();
    expect(r.usage.cacheWriteTokens).toBeUndefined();
  });

  it('echoes back the model and stop_reason from the response', async () => {
    const { client } = fakeClient({
      model: 'claude-sonnet-4-7',
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 't', name: 'submit', input: {} }],
    });
    const llm = new LlmClient({ client });
    const r = await llm.call(baseOpts);
    expect(r.model).toBe('claude-sonnet-4-7');
    expect(r.stopReason).toBe('tool_use');
  });

  it('reports a non-negative latencyMs', async () => {
    const { client } = fakeClient({ content: [{ type: 'text', text: 'ok' }] });
    const llm = new LlmClient({ client });
    const r = await llm.call(baseOpts);
    expect(Number.isFinite(r.latencyMs)).toBe(true);
    expect(r.latencyMs).toBeGreaterThanOrEqual(0);
  });
});

describe('LlmClient.call — abort + error propagation', () => {
  it('passes the AbortSignal through to messages.create', async () => {
    const { client, calls } = fakeClient({ content: [{ type: 'text', text: 'ok' }] });
    const llm = new LlmClient({ client });
    const ac = new AbortController();
    await llm.call({ ...baseOpts, signal: ac.signal });
    expect(calls[0]?.signal).toBe(ac.signal);
  });

  it('omits signal from request opts when not supplied', async () => {
    const { client, calls } = fakeClient({ content: [{ type: 'text', text: 'ok' }] });
    const llm = new LlmClient({ client });
    await llm.call(baseOpts);
    expect(calls[0]?.signal).toBeUndefined();
  });

  it('propagates SDK errors unchanged', async () => {
    const client: AnthropicLike = {
      messages: {
        create: vi.fn(() => Promise.reject(new Error('rate_limit_exceeded'))),
      },
    };
    const llm = new LlmClient({ client });
    await expect(llm.call(baseOpts)).rejects.toThrow('rate_limit_exceeded');
  });
});

describe('LlmClient construction + lazy SDK materialization', () => {
  it('does not require apiKey when client is injected', () => {
    const { client } = fakeClient({ content: [] });
    expect(() => new LlmClient({ client })).not.toThrow();
  });

  // E2E pass found that constructing the SDK eagerly broke commands
  // that never need the LLM (qaira review on no pending; qaira run
  // --no-classify --no-heal --no-defect; qaira snapshot capture).
  // The SDK is now constructed lazily on the first .call().
  it('does not require apiKey at construction when no api key is set', () => {
    const orig = process.env['ANTHROPIC_API_KEY'];
    delete process.env['ANTHROPIC_API_KEY'];
    try {
      expect(() => new LlmClient()).not.toThrow();
    } finally {
      if (orig === undefined) delete process.env['ANTHROPIC_API_KEY'];
      else process.env['ANTHROPIC_API_KEY'] = orig;
    }
  });

  // W11-T4 friction fix: missing-key path used to fall through to the
  // SDK's generic "Could not resolve authentication method" error.
  // Now we throw a Qaira-branded error with a code + a console URL —
  // but only at .call() time, not construction time.
  it('throws qaira.llm.api_key_missing on first .call() when ANTHROPIC_API_KEY is unset', async () => {
    // B3: error is now a real LlmError (extends QairaError) rather
    // than a base Error with a `.code` patched on. instanceof check
    // is the regression guard for the cast removal.
    const { LlmError } = await import('@qaira/shared');
    const orig = process.env['ANTHROPIC_API_KEY'];
    delete process.env['ANTHROPIC_API_KEY'];
    try {
      const llm = new LlmClient();
      let caught: (Error & { code?: string }) | null = null;
      try {
        await llm.call({ systemPrompt: 's', userPrompt: 'u' });
      } catch (e) {
        caught = e as Error & { code?: string };
      }
      expect(caught).not.toBeNull();
      expect(caught).toBeInstanceOf(LlmError);
      expect(caught?.code).toBe('qaira.llm.api_key_missing');
      expect(caught?.message).toContain('ANTHROPIC_API_KEY');
      expect(caught?.message).toContain('console.anthropic.com');
      expect(caught?.message).toContain('qaira doctor');
    } finally {
      if (orig === undefined) delete process.env['ANTHROPIC_API_KEY'];
      else process.env['ANTHROPIC_API_KEY'] = orig;
    }
  });

  it('honours an explicitly supplied apiKey even when the env var is unset', () => {
    const orig = process.env['ANTHROPIC_API_KEY'];
    delete process.env['ANTHROPIC_API_KEY'];
    try {
      // Construction must succeed; we don't actually call the SDK.
      expect(() => new LlmClient({ apiKey: 'sk-ant-test' })).not.toThrow();
    } finally {
      if (orig === undefined) delete process.env['ANTHROPIC_API_KEY'];
      else process.env['ANTHROPIC_API_KEY'] = orig;
    }
  });

  it('treats whitespace-only ANTHROPIC_API_KEY as missing on first call', async () => {
    const orig = process.env['ANTHROPIC_API_KEY'];
    process.env['ANTHROPIC_API_KEY'] = '   ';
    try {
      const llm = new LlmClient();
      let caught: (Error & { code?: string }) | null = null;
      try {
        await llm.call({ systemPrompt: 's', userPrompt: 'u' });
      } catch (e) {
        caught = e as Error & { code?: string };
      }
      expect(caught?.code).toBe('qaira.llm.api_key_missing');
    } finally {
      if (orig === undefined) delete process.env['ANTHROPIC_API_KEY'];
      else process.env['ANTHROPIC_API_KEY'] = orig;
    }
  });
});

// Live test H1: calls stream so a long generation is not cut off by a
// whole-call limit, and every streamed event counts as activity.
describe('LlmClient.call — streaming', () => {
  it('streams when the SDK offers messages.stream, reporting activity per event', async () => {
    const final = {
      id: 'msg_s',
      model: 'claude-sonnet-4-6',
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id: 'toolu_1', name: 'submit', input: { a: 1 } }],
      usage: { input_tokens: 10, output_tokens: 20 },
    };
    const seen: Array<{ params: Record<string, unknown>; signal?: AbortSignal }> = [];
    const client = {
      messages: {
        create: vi.fn(() => Promise.reject(new Error('non-streaming path used'))),
        stream: vi.fn((params: Record<string, unknown>, opts?: { signal?: AbortSignal }) => {
          seen.push({ params, ...(opts?.signal ? { signal: opts.signal } : {}) });
          return {
            async *[Symbol.asyncIterator]() {
              yield { type: 'message_start' };
              yield { type: 'content_block_delta' };
              yield { type: 'message_stop' };
            },
            finalMessage: async () => final,
          };
        }),
      },
    } as unknown as AnthropicLike;
    let activity = 0;
    const ac = new AbortController();
    const r = await new LlmClient({ client }).call({
      ...baseOpts,
      maxTokens: 32_768,
      signal: ac.signal,
      onActivity: () => activity++,
    });
    expect(activity).toBe(3);
    expect(seen[0]?.params['max_tokens']).toBe(32_768);
    expect(seen[0]?.signal).toBe(ac.signal);
    expect(r.toolCalls).toEqual([{ id: 'toolu_1', name: 'submit', input: { a: 1 } }]);
    expect(r.stopReason).toBe('tool_use');
    expect(r.usage).toEqual({ inputTokens: 10, outputTokens: 20 });
  });

  it('maps a rejected key thrown mid-stream like a non-streaming one', async () => {
    const client = {
      messages: {
        create: vi.fn(),
        stream: vi.fn(() => ({
          // eslint-disable-next-line require-yield
          async *[Symbol.asyncIterator]() {
            throw Object.assign(new Error('401 authentication_error'), { status: 401 });
          },
          finalMessage: async () => ({}),
        })),
      },
    } as unknown as AnthropicLike;
    await expect(new LlmClient({ client }).call(baseOpts)).rejects.toMatchObject({
      code: 'qaira.llm.api_key_rejected',
    });
  });
});

// Claude Sonnet 5.5 / Opus 5.5 / Fable 5.1 reject a forced tool_choice and
// sampling parameters with HTTP 400; the client asks for the tool in the
// prompt instead and leaves temperature out.
describe('LlmClient.call — Claude 5.5-era models', () => {
  const submit = {
    name: 'submit',
    description: 'Submit DesignSpec',
    input_schema: { type: 'object' },
  };

  it.each(['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-fable-5-1'])(
    '%s: auto tool_choice, a prompt instruction, and no temperature',
    async (model) => {
      const { client, calls } = fakeClient({ content: [{ type: 'text', text: 'ok' }] });
      await new LlmClient({ client, defaultModel: model }).call({
        ...baseOpts,
        temperature: 0.2,
        tools: [submit],
        toolChoice: { type: 'tool', name: 'submit' },
      });
      const params = calls[0]!.params as Record<string, unknown>;
      expect(params['tool_choice']).toEqual({ type: 'auto' });
      expect(params).not.toHaveProperty('temperature');
      // Strict tool use keeps the input schema-valid when the call cannot be forced.
      expect(params['tools']).toEqual([
        { ...submit, input_schema: { type: 'object', additionalProperties: false }, strict: true },
      ]);
      expect(params['system']).toBe(
        `${baseOpts.systemPrompt}

Answer by calling the \`submit\` tool exactly once, with your complete answer as its input. Do not answer in plain text.`,
      );
    },
  );

  it('is the default model', async () => {
    const { client, calls } = fakeClient({ content: [{ type: 'text', text: 'ok' }] });
    await new LlmClient({ client }).call(baseOpts);
    expect(calls[0]?.params.model).toBe('claude-sonnet-5-5');
  });

  it('keeps temperature off Opus 4.7 but keeps its forced tool choice', async () => {
    const { client, calls } = fakeClient({ content: [{ type: 'text', text: 'ok' }] });
    await new LlmClient({ client, defaultModel: 'claude-opus-4-7' }).call({
      ...baseOpts,
      temperature: 0.2,
      tools: [submit],
      toolChoice: { type: 'tool', name: 'submit' },
    });
    expect(calls[0]?.params).not.toHaveProperty('temperature');
    expect(calls[0]?.params.tool_choice).toEqual({ type: 'tool', name: 'submit' });
  });

  it('ignores thinking blocks and reads the tool call', async () => {
    const { client } = fakeClient({
      model: 'claude-sonnet-5-5',
      stop_reason: 'tool_use',
      content: [
        { type: 'thinking', thinking: '' } as never,
        { type: 'tool_use', id: 't1', name: 'submit', input: { ok: true } },
      ],
    });
    const r = await new LlmClient({ client }).call(baseOpts);
    expect(r.toolCalls).toEqual([{ id: 't1', name: 'submit', input: { ok: true } }]);
    expect(r.output).toBe('');
  });
});
