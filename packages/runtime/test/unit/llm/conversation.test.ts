/**
 * Qaira 0.2 (agent core, ticket A1): multi-turn conversations with tool calls
 * and tool results, streamed text and prompt caching, on every adapter.
 */
import { describe, expect, it, vi } from 'vitest';
import { type AnthropicLike, LlmClient } from '../../../src/llm/client.js';
import { type OpenAiLike, OpenAiClient } from '../../../src/llm/openai-client.js';
import type { LlmCallOptions, LlmMessage } from '../../../src/llm/types.js';
import { MockLlmClient } from '../../../src/test-helpers/mock-llm-client.js';

const readFile = {
  name: 'read_file',
  description: 'Read a project file',
  input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
};

/** A conversation: ask, the model calls a tool, the tool answers. */
function conversation(assistant: LlmMessage): LlmCallOptions {
  return {
    systemPrompt: 'You are Qaira.',
    userPrompt: '',
    tools: [readFile],
    toolChoice: { type: 'auto' },
    messages: [
      { role: 'user', content: [{ type: 'text', text: 'What does the login test check?' }] },
      assistant,
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Keep it short.' },
          { type: 'tool_result', toolCallId: 'call_1', content: 'expect(page).toHaveURL(/dash/)' },
          { type: 'tool_result', toolCallId: 'call_2', content: 'ENOENT', isError: true },
        ],
      },
    ],
  };
}

const neutralAssistant: LlmMessage = {
  role: 'assistant',
  content: [
    { type: 'text', text: 'Reading it.' },
    { type: 'tool_call', id: 'call_1', name: 'read_file', input: { path: 'tests/login.spec.ts' } },
    { type: 'tool_call', id: 'call_2', name: 'read_file', input: { path: 'missing.ts' } },
  ],
};

describe('Anthropic adapter — conversations', () => {
  function streamingClient(final: Record<string, unknown>, events: unknown[] = []) {
    const seen: Array<Record<string, unknown>> = [];
    const client = {
      messages: {
        create: vi.fn(),
        stream: vi.fn((params: Record<string, unknown>) => {
          seen.push(params);
          return {
            async *[Symbol.asyncIterator]() {
              for (const e of events) yield e;
            },
            finalMessage: async () => final,
          };
        }),
      },
    } as unknown as AnthropicLike;
    return { client, seen };
  }
  const final = {
    id: 'msg_1',
    model: 'claude-sonnet-5-5',
    stop_reason: 'end_turn',
    content: [{ type: 'text', text: 'It checks the dashboard URL.' }],
    usage: { input_tokens: 10, output_tokens: 5 },
  };

  it('sends the conversation as messages, tool results first and errors flagged', async () => {
    const { client, seen } = streamingClient(final);
    await new LlmClient({ client }).call(conversation(neutralAssistant));
    expect(seen[0]!['messages']).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'What does the login test check?' }] },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Reading it.' },
          {
            type: 'tool_use',
            id: 'call_1',
            name: 'read_file',
            input: { path: 'tests/login.spec.ts' },
          },
          { type: 'tool_use', id: 'call_2', name: 'read_file', input: { path: 'missing.ts' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'call_1', content: 'expect(page).toHaveURL(/dash/)' },
          { type: 'tool_result', tool_use_id: 'call_2', content: 'ENOENT', is_error: true },
          { type: 'text', text: 'Keep it short.' },
        ],
      },
    ]);
  });

  it('replays its own assistant turn verbatim from providerData', async () => {
    const { client, seen } = streamingClient(final);
    const raw = [{ type: 'thinking', thinking: 'internal', signature: 'sig' }, ...final.content];
    await new LlmClient({ client }).call(
      conversation({ ...neutralAssistant, providerData: { provider: 'anthropic', items: raw } }),
    );
    expect((seen[0]!['messages'] as Array<{ content: unknown }>)[1]!.content).toEqual(raw);
  });

  it('streams text deltas and returns the turn as a replayable message', async () => {
    const { client } = streamingClient(final, [
      { type: 'message_start' },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'It checks ' } },
      { type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{' } },
      { type: 'content_block_delta', delta: { type: 'text_delta', text: 'the URL.' } },
    ]);
    const deltas: string[] = [];
    const r = await new LlmClient({ client }).call({
      ...conversation(neutralAssistant),
      onText: (d) => deltas.push(d),
    });
    expect(deltas).toEqual(['It checks ', 'the URL.']);
    expect(r.assistantMessage).toEqual({
      role: 'assistant',
      content: [{ type: 'text', text: 'It checks the dashboard URL.' }],
      providerData: { provider: 'anthropic', items: final.content },
    });
  });

  it('places cache breakpoints on the system prompt, the tools and the newest message', async () => {
    const { client, seen } = streamingClient(final);
    await new LlmClient({ client }).call({ ...conversation(neutralAssistant), cache: true });
    const params = seen[0]!;
    expect(params['system']).toEqual([
      { type: 'text', text: 'You are Qaira.', cache_control: { type: 'ephemeral' } },
    ]);
    expect((params['tools'] as Array<Record<string, unknown>>).at(-1)).toMatchObject({
      cache_control: { type: 'ephemeral' },
    });
    const last = (params['messages'] as Array<{ content: Array<Record<string, unknown>> }>).at(-1)!;
    expect(last.content.at(-1)).toMatchObject({ cache_control: { type: 'ephemeral' } });
    expect(last.content[0]).not.toHaveProperty('cache_control');
  });

  it('leaves single-shot calls unchanged', async () => {
    const { client, seen } = streamingClient(final);
    await new LlmClient({ client }).call({ systemPrompt: 's', userPrompt: 'u' });
    expect(seen[0]!['system']).toBe('s');
    expect(seen[0]!['messages']).toEqual([{ role: 'user', content: 'u' }]);
  });
});

describe('OpenAI adapter — conversations', () => {
  function responsesClient(response: unknown) {
    const seen: Array<Record<string, unknown>> = [];
    const client: OpenAiLike = {
      chat: { completions: { create: vi.fn() } },
      responses: {
        create: vi.fn(async (params: Record<string, unknown>) => {
          seen.push(params);
          return response as never;
        }),
      },
    };
    return { client, seen };
  }

  it('sends the conversation as Responses input items, without ids or reasoning', async () => {
    const { client, seen } = responsesClient({
      model: 'gpt-6.1-sol',
      status: 'completed',
      output: [{ type: 'message', content: [{ type: 'output_text', text: 'Done.' }] }],
      usage: { input_tokens: 10, output_tokens: 2 },
    });
    const r = await new OpenAiClient({ client }).call({
      ...conversation({
        ...neutralAssistant,
        providerData: { provider: 'anthropic', items: [{ type: 'thinking' }] },
      }),
      model: 'gpt-6.1-sol',
    });
    expect(seen[0]!['input']).toEqual([
      {
        role: 'user',
        content: [{ type: 'input_text', text: 'What does the login test check?' }],
      },
      { role: 'assistant', content: [{ type: 'output_text', text: 'Reading it.' }] },
      {
        type: 'function_call',
        call_id: 'call_1',
        name: 'read_file',
        arguments: '{"path":"tests/login.spec.ts"}',
      },
      {
        type: 'function_call',
        call_id: 'call_2',
        name: 'read_file',
        arguments: '{"path":"missing.ts"}',
      },
      {
        type: 'function_call_output',
        call_id: 'call_1',
        output: 'expect(page).toHaveURL(/dash/)',
      },
      { type: 'function_call_output', call_id: 'call_2', output: 'ENOENT' },
      { role: 'user', content: [{ type: 'input_text', text: 'Keep it short.' }] },
    ]);
    expect(r.assistantMessage).toEqual({
      role: 'assistant',
      content: [{ type: 'text', text: 'Done.' }],
    });
  });

  it('streams Responses text deltas', async () => {
    const final = {
      model: 'gpt-6.1-sol',
      status: 'completed',
      output: [
        { type: 'message', content: [{ type: 'output_text', text: 'Hello there' }] },
        {
          type: 'function_call',
          call_id: 'call_9',
          name: 'read_file',
          arguments: '{"path":"a.ts"}',
        },
      ],
      usage: { input_tokens: 1, output_tokens: 1 },
    };
    const { client } = responsesClient({
      async *[Symbol.asyncIterator]() {
        yield { type: 'response.output_text.delta', delta: 'Hello ' };
        yield { type: 'response.output_text.delta', delta: 'there' };
        yield { type: 'response.completed', response: final };
      },
    });
    const deltas: string[] = [];
    const r = await new OpenAiClient({ client }).call({
      ...conversation(neutralAssistant),
      model: 'gpt-6.1-sol',
      onText: (d) => deltas.push(d),
    });
    expect(deltas).toEqual(['Hello ', 'there']);
    expect(r.assistantMessage?.content).toEqual([
      { type: 'text', text: 'Hello there' },
      { type: 'tool_call', id: 'call_9', name: 'read_file', input: { path: 'a.ts' } },
    ]);
  });

  it('sends the conversation as Chat Completions messages for older models', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const client: OpenAiLike = {
      chat: {
        completions: {
          create: vi.fn(async (params: Record<string, unknown>) => {
            seen.push(params);
            return {
              async *[Symbol.asyncIterator]() {
                yield { model: 'gpt-4o', choices: [{ delta: { content: 'Sh' } }] };
                yield {
                  model: 'gpt-4o',
                  choices: [{ delta: { content: 'ort.' }, finish_reason: 'stop' }],
                };
              },
            } as never;
          }),
        },
      },
    };
    const deltas: string[] = [];
    const r = await new OpenAiClient({ client }).call({
      ...conversation(neutralAssistant),
      model: 'gpt-4o',
      onText: (d) => deltas.push(d),
    });
    expect(seen[0]!['messages']).toEqual([
      { role: 'system', content: 'You are Qaira.' },
      {
        role: 'user',
        content: [{ type: 'text', text: 'What does the login test check?' }],
      },
      {
        role: 'assistant',
        content: 'Reading it.',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"tests/login.spec.ts"}' },
          },
          {
            id: 'call_2',
            type: 'function',
            function: { name: 'read_file', arguments: '{"path":"missing.ts"}' },
          },
        ],
      },
      { role: 'tool', tool_call_id: 'call_1', content: 'expect(page).toHaveURL(/dash/)' },
      { role: 'tool', tool_call_id: 'call_2', content: 'ENOENT' },
      { role: 'user', content: [{ type: 'text', text: 'Keep it short.' }] },
    ]);
    expect(deltas).toEqual(['Sh', 'ort.']);
    expect(r.assistantMessage).toEqual({
      role: 'assistant',
      content: [{ type: 'text', text: 'Short.' }],
    });
  });
});

describe('MockLlmClient — conversations', () => {
  it('records the conversation, streams scripted text and returns the turn', async () => {
    const llm = new MockLlmClient();
    llm.enqueue({
      output: 'Reading it.',
      toolCalls: [{ id: 'call_1', name: 'read_file', input: { path: 'a.ts' } }],
    });
    const deltas: string[] = [];
    const r = await llm.call({ ...conversation(neutralAssistant), onText: (d) => deltas.push(d) });
    expect(llm.lastCall()?.opts.messages).toHaveLength(3);
    expect(deltas).toEqual(['Reading it.']);
    expect(r.assistantMessage?.content).toEqual([
      { type: 'text', text: 'Reading it.' },
      { type: 'tool_call', id: 'call_1', name: 'read_file', input: { path: 'a.ts' } },
    ]);
  });
});
