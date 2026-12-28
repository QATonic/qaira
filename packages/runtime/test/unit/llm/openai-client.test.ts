import { describe, expect, it, vi } from 'vitest';
import { OpenAiClient, usesResponsesApi, type OpenAiLike } from '../../../src/llm/openai-client.js';
import type { LlmCallOptions } from '../../../src/llm/types.js';

interface RecordedCall {
  params: Record<string, any>;
  signal?: AbortSignal;
}

interface FakeChoice {
  finish_reason?: string | null;
  content?: string | null;
  tool_calls?: Array<{ id: string; name: string; arguments: string }> | null;
}
interface FakeResponse {
  model?: string;
  choices?: FakeChoice[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    cached_tokens?: number;
  };
}

function fakeClient(
  responseOrFn: FakeResponse | ((params: unknown) => FakeResponse | Promise<FakeResponse>),
): { client: OpenAiLike; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const client: OpenAiLike = {
    chat: {
      completions: {
        create: vi.fn(async (params: any, opts?: { signal?: AbortSignal }) => {
          const recorded: RecordedCall = { params };
          if (opts?.signal !== undefined) recorded.signal = opts.signal;
          calls.push(recorded);
          const r = typeof responseOrFn === 'function' ? await responseOrFn(params) : responseOrFn;
          const ch = r.choices ?? [{ finish_reason: 'stop', content: '' }];
          return {
            model: r.model ?? 'gpt-4o',
            choices: ch.map((c) => ({
              finish_reason: c.finish_reason ?? 'stop',
              message: {
                content: c.content ?? null,
                tool_calls: (c.tool_calls ?? null)?.map((t) => ({
                  id: t.id,
                  type: 'function',
                  function: { name: t.name, arguments: t.arguments },
                })),
              },
            })),
            usage: {
              prompt_tokens: r.usage?.prompt_tokens ?? 0,
              completion_tokens: r.usage?.completion_tokens ?? 0,
              prompt_tokens_details: { cached_tokens: r.usage?.cached_tokens ?? 0 },
            },
          } as any;
        }),
      },
    },
  };
  return { client, calls };
}

// The GPT-4 family is called through Chat Completions (these tests); GPT-5 and
// later through the Responses API (tested below).
const baseOpts: LlmCallOptions = {
  model: 'gpt-4o',
  systemPrompt: 'You are a senior QA engineer.',
  userPrompt: 'Generate a DesignSpec for signup.',
};

describe('OpenAiClient — request shaping', () => {
  it('carries the system prompt as a leading system-role message', async () => {
    const { client, calls } = fakeClient({});
    await new OpenAiClient({ client }).call(baseOpts);
    const msgs = calls[0].params['messages'];
    expect(msgs[0]).toEqual({ role: 'system', content: baseOpts.systemPrompt });
    expect(msgs[1]).toEqual({ role: 'user', content: baseOpts.userPrompt });
  });

  it('maps a forced tool choice to OpenAI function form + strict tool def', async () => {
    const { client, calls } = fakeClient({});
    await new OpenAiClient({ client }).call({
      ...baseOpts,
      tools: [
        {
          name: 'submit',
          description: 'submit output',
          input_schema: {
            type: 'object',
            properties: { x: { type: 'string', minLength: 1 } },
            required: ['x'],
          },
        },
      ],
      toolChoice: { type: 'tool', name: 'submit' },
    });
    const p = calls[0].params;
    expect(p['tool_choice']).toEqual({ type: 'function', function: { name: 'submit' } });
    expect(p['tools'][0].type).toBe('function');
    expect(p['tools'][0].function.strict).toBe(true);
    // strictify must have stripped minLength and set additionalProperties:false
    expect(p['tools'][0].function.parameters.additionalProperties).toBe(false);
    expect(p['tools'][0].function.parameters.properties.x.minLength).toBeUndefined();
  });

  it("maps toolChoice 'any' → 'required' and 'auto' → 'auto'", async () => {
    const { client, calls } = fakeClient({});
    const c = new OpenAiClient({ client });
    await c.call({ ...baseOpts, toolChoice: { type: 'any' } });
    expect(calls[0].params['tool_choice']).toBe('required');
    await c.call({ ...baseOpts, toolChoice: { type: 'auto' } });
    expect(calls[1].params['tool_choice']).toBe('auto');
  });

  it('forwards the abort signal', async () => {
    const { client, calls } = fakeClient({});
    const ac = new AbortController();
    await new OpenAiClient({ client }).call({ ...baseOpts, signal: ac.signal });
    expect(calls[0].signal).toBe(ac.signal);
  });
});

describe('OpenAiClient — response mapping', () => {
  it('parses tool_calls.function.arguments (a JSON string) into a parsed object', async () => {
    const { client } = fakeClient({
      choices: [
        {
          finish_reason: 'tool_calls',
          tool_calls: [{ id: 'call_1', name: 'submit', arguments: '{"a":1,"b":"two"}' }],
        },
      ],
    });
    const r = await new OpenAiClient({ client }).call(baseOpts);
    expect(r.toolCalls).toHaveLength(1);
    expect(r.toolCalls[0]).toEqual({ id: 'call_1', name: 'submit', input: { a: 1, b: 'two' } });
    expect(r.stopReason).toBe('tool_use'); // tool_calls → tool_use
  });

  it('maps finish_reason length → max_tokens and stop → end_turn', async () => {
    const { client: c1 } = fakeClient({ choices: [{ finish_reason: 'length', content: 'x' }] });
    expect((await new OpenAiClient({ client: c1 }).call(baseOpts)).stopReason).toBe('max_tokens');
    const { client: c2 } = fakeClient({ choices: [{ finish_reason: 'stop', content: 'done' }] });
    const r2 = await new OpenAiClient({ client: c2 }).call(baseOpts);
    expect(r2.stopReason).toBe('end_turn');
    expect(r2.output).toBe('done');
  });

  it('renames usage fields and splits cached tokens out of input', async () => {
    const { client } = fakeClient({
      model: 'gpt-4o',
      choices: [{ finish_reason: 'stop', content: 'hi' }],
      usage: { prompt_tokens: 1000, completion_tokens: 200, cached_tokens: 400 },
    });
    const r = await new OpenAiClient({ client }).call(baseOpts);
    // prompt_tokens includes cached → uncached input = 1000 - 400 = 600
    expect(r.usage.inputTokens).toBe(600);
    expect(r.usage.outputTokens).toBe(200);
    expect(r.usage.cacheReadTokens).toBe(400);
    expect(r.costUsdCents).toBeGreaterThan(0);
    expect(r.model).toBe('gpt-4o');
  });

  it('strips null-valued keys (strict-mode optionals) so .optional() Zod fields validate', async () => {
    const { client } = fakeClient({
      choices: [
        {
          finish_reason: 'tool_calls',
          tool_calls: [
            {
              id: 'c1',
              name: 'submit',
              // strict mode forces every key present; optionals come back null
              arguments: JSON.stringify({
                title: 'A defect',
                screenshotPath: null,
                reproSteps: null,
                nested: { kept: 'x', dropped: null },
                rows: [{ a: 1, b: null }],
              }),
            },
          ],
        },
      ],
    });
    const r = await new OpenAiClient({ client }).call(baseOpts);
    expect(r.toolCalls[0].input).toEqual({
      title: 'A defect',
      nested: { kept: 'x' },
      rows: [{ a: 1 }],
    });
  });

  it('throws a clear LlmError when arguments are not valid JSON', async () => {
    const { client } = fakeClient({
      choices: [
        {
          finish_reason: 'tool_calls',
          tool_calls: [{ id: 'c1', name: 'submit', arguments: '{not json' }],
        },
      ],
    });
    await expect(new OpenAiClient({ client }).call(baseOpts)).rejects.toThrow(
      /non-JSON arguments/i,
    );
  });
});

describe('OpenAiClient — api key', () => {
  it('throws an OPENAI_API_KEY-specific error when no key/client is available', async () => {
    const prev = process.env['OPENAI_API_KEY'];
    delete process.env['OPENAI_API_KEY'];
    try {
      await expect(new OpenAiClient().call(baseOpts)).rejects.toThrow(/OPENAI_API_KEY/);
    } finally {
      if (prev !== undefined) process.env['OPENAI_API_KEY'] = prev;
    }
  });
});

// Live test H1: calls stream; tool-call arguments arrive in pieces and usage
// in the final chunk (requested with stream_options.include_usage).
describe('OpenAiClient — streaming', () => {
  function streamingClient(chunks: unknown[]): { client: OpenAiLike; params: any[] } {
    const params: any[] = [];
    const client: OpenAiLike = {
      chat: {
        completions: {
          create: vi.fn(async (p: any) => {
            params.push(p);
            return {
              async *[Symbol.asyncIterator]() {
                for (const c of chunks) yield c;
              },
            } as any;
          }),
        },
      },
    };
    return { client, params };
  }

  const chunks = [
    {
      model: 'gpt-4o-2024-08-06',
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: 'call_1',
                type: 'function',
                function: { name: 'submit', arguments: '{"a":' },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    },
    {
      model: 'gpt-4o-2024-08-06',
      choices: [
        {
          index: 0,
          delta: { tool_calls: [{ index: 0, function: { arguments: '1,"b":null}' } }] },
          finish_reason: null,
        },
      ],
    },
    {
      model: 'gpt-4o-2024-08-06',
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
    },
    {
      model: 'gpt-4o-2024-08-06',
      choices: [],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 40,
        prompt_tokens_details: { cached_tokens: 30 },
      },
    },
  ];

  it('requests a stream with usage and assembles tool calls, stop reason and usage', async () => {
    const { client, params } = streamingClient(chunks);
    let activity = 0;
    const r = await new OpenAiClient({ client }).call({
      ...baseOpts,
      onActivity: () => activity++,
    });
    expect(params[0]).toMatchObject({ stream: true, stream_options: { include_usage: true } });
    expect(activity).toBe(4);
    expect(r.toolCalls).toEqual([{ id: 'call_1', name: 'submit', input: { a: 1 } }]);
    expect(r.stopReason).toBe('tool_use');
    expect(r.model).toBe('gpt-4o-2024-08-06');
    expect(r.usage).toEqual({ inputTokens: 70, outputTokens: 40, cacheReadTokens: 30 });
  });

  it("clamps max_tokens to the model's output limit (gpt-4o allows 16_384)", async () => {
    const { client, params } = streamingClient(chunks);
    await new OpenAiClient({ client }).call({ ...baseOpts, maxTokens: 32_768 });
    expect(params[0].max_tokens).toBe(16_384);
  });
});

// GPT-5 and later: function tools need the Responses API (Chat Completions
// rejects them with reasoning on, and GPT-6 Sol/Astra cannot turn it off).
describe('OpenAiClient — Responses API (GPT-5 and later)', () => {
  const submit = {
    name: 'submit',
    description: 'Submit DesignSpec',
    input_schema: {
      type: 'object',
      properties: { title: { type: 'string' }, note: { type: 'string' } },
      required: ['title'],
    },
  };

  function responsesClient(
    response: Record<string, unknown> | AsyncIterable<Record<string, unknown>>,
  ): { client: OpenAiLike; calls: RecordedCall[] } {
    const calls: RecordedCall[] = [];
    const client: OpenAiLike = {
      chat: {
        completions: {
          create: vi.fn(async () => {
            throw new Error('Chat Completions must not be used for this model');
          }),
        },
      },
      responses: {
        create: vi.fn(async (params: any, opts?: { signal?: AbortSignal }) => {
          const recorded: RecordedCall = { params };
          if (opts?.signal !== undefined) recorded.signal = opts.signal;
          calls.push(recorded);
          return response as any;
        }),
      },
    };
    return { client, calls };
  }

  const completed = {
    model: 'gpt-6.1-sol',
    status: 'completed',
    output: [
      { type: 'reasoning', id: 'rs_1' },
      {
        type: 'function_call',
        id: 'fc_1',
        call_id: 'call_1',
        name: 'submit',
        arguments: '{"title":"Signup","note":null}',
      },
    ],
    usage: { input_tokens: 1000, output_tokens: 500, input_tokens_details: { cached_tokens: 400 } },
  };

  it('is the default model and sends the forced strict tool in Responses form', async () => {
    const { client, calls } = responsesClient(completed);
    const { model: _model, ...opts } = baseOpts;
    await new OpenAiClient({ client }).call({
      ...opts,
      temperature: 0.2,
      maxTokens: 500_000,
      tools: [submit],
      toolChoice: { type: 'tool', name: 'submit' },
    });
    const params = calls[0]!.params;
    expect(params['model']).toBe('gpt-6.1-sol');
    expect(params['instructions']).toBe(baseOpts.systemPrompt);
    expect(params['input']).toEqual([
      { role: 'user', content: [{ type: 'input_text', text: baseOpts.userPrompt }] },
    ]);
    expect(params['tool_choice']).toEqual({ type: 'function', name: 'submit' });
    expect(params['tools'][0]).toMatchObject({ type: 'function', name: 'submit', strict: true });
    expect(params['tools'][0].parameters.additionalProperties).toBe(false);
    expect(params['max_output_tokens']).toBe(128_000);
    expect(params['store']).toBe(false);
    expect(params).not.toHaveProperty('temperature');
    expect(params).not.toHaveProperty('max_tokens');
  });

  it('maps the function call, usage (cached split out) and stop reason', async () => {
    const { client } = responsesClient(completed);
    const r = await new OpenAiClient({ client }).call({ ...baseOpts, model: 'gpt-6.1-sol' });
    expect(r.toolCalls).toEqual([{ id: 'call_1', name: 'submit', input: { title: 'Signup' } }]);
    expect(r.usage).toEqual({ inputTokens: 600, outputTokens: 500, cacheReadTokens: 400 });
    expect(r.stopReason).toBe('tool_use');
    expect(r.model).toBe('gpt-6.1-sol');
  });

  it('reads the final response from a stream and reports activity', async () => {
    async function* events(): AsyncIterable<Record<string, unknown>> {
      yield { type: 'response.created' };
      yield { type: 'response.function_call_arguments.delta' };
      yield { type: 'response.completed', response: completed };
    }
    const { client } = responsesClient(events());
    const onActivity = vi.fn();
    const r = await new OpenAiClient({ client }).call({
      ...baseOpts,
      model: 'gpt-6.1-sol',
      onActivity,
    });
    expect(onActivity).toHaveBeenCalledTimes(3);
    expect(r.toolCalls[0]?.name).toBe('submit');
  });

  it('maps a truncated response to max_tokens and text output', async () => {
    const { client } = responsesClient({
      model: 'gpt-6.1-sol',
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'partial' }] }],
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    const r = await new OpenAiClient({ client }).call({ ...baseOpts, model: 'gpt-6.1-sol' });
    expect(r.stopReason).toBe('max_tokens');
    expect(r.output).toBe('partial');
  });

  it('sends images as input_image data URLs after their labels', async () => {
    const { client, calls } = responsesClient(completed);
    await new OpenAiClient({ client }).call({
      ...baseOpts,
      model: 'gpt-6.1-sol',
      images: [{ label: 'Baseline', mediaType: 'image/png', data: 'AAAA' }],
    });
    expect(calls[0]!.params['input'][0].content).toEqual([
      { type: 'input_text', text: baseOpts.userPrompt },
      { type: 'input_text', text: 'Baseline' },
      { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'high' },
    ]);
  });

  it('routes models by family', () => {
    expect(usesResponsesApi('gpt-6.1-sol')).toBe(true);
    expect(usesResponsesApi('gpt-5.5')).toBe(true);
    expect(usesResponsesApi('o4-mini')).toBe(true);
    expect(usesResponsesApi('gpt-4o')).toBe(false);
    expect(usesResponsesApi('gpt-4.1-mini')).toBe(false);
  });
});
