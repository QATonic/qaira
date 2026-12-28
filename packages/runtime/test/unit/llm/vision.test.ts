/**
 * Defect 12: image content blocks reach the model for both providers.
 */
import { describe, expect, it } from 'vitest';
import { type AnthropicLike, LlmClient } from '../../../src/llm/client.js';
import { OpenAiClient, type OpenAiLike } from '../../../src/llm/openai-client.js';
import type { LlmCallOptions, LlmImage } from '../../../src/llm/types.js';

const PNG_1PX =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const images: LlmImage[] = [
  { label: '[Image 1: baseline]', mediaType: 'image/png', data: PNG_1PX },
  { label: '[Image 2: current]', mediaType: 'image/png', data: PNG_1PX },
  { label: '[Image 3: diff]', mediaType: 'image/png', data: PNG_1PX },
];

const opts: LlmCallOptions = {
  systemPrompt: 'sys',
  userPrompt: 'Classify this diff.',
  images,
};

function anthropicFake(): { client: AnthropicLike; params: Array<Record<string, any>> } {
  const params: Array<Record<string, any>> = [];
  const client = {
    messages: {
      create: async (p: Record<string, any>) => {
        params.push(p);
        return {
          id: 'm',
          model: 'claude-test',
          stop_reason: 'end_turn',
          content: [],
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      },
    },
  } as unknown as AnthropicLike;
  return { client, params };
}

function openaiFake(): { client: OpenAiLike; params: Array<Record<string, any>> } {
  const params: Array<Record<string, any>> = [];
  const client = {
    chat: {
      completions: {
        create: async (p: Record<string, any>) => {
          params.push(p);
          return {
            model: 'gpt-test',
            choices: [{ finish_reason: 'stop', message: { content: '' } }],
            usage: { prompt_tokens: 1, completion_tokens: 1 },
          };
        },
      },
    },
  } as unknown as OpenAiLike;
  return { client, params };
}

describe('Anthropic client — image content blocks', () => {
  it('sends the prompt text then each label + base64 image block, in order', async () => {
    const { client, params } = anthropicFake();
    await new LlmClient({ client }).call(opts);
    const content = params[0]!['messages'][0].content as Array<Record<string, any>>;
    expect(Array.isArray(content)).toBe(true);
    expect(content[0]).toEqual({ type: 'text', text: 'Classify this diff.' });
    const imageBlocks = content.filter((b) => b['type'] === 'image');
    expect(imageBlocks).toHaveLength(3);
    for (const b of imageBlocks) {
      expect(b['source']).toEqual({ type: 'base64', media_type: 'image/png', data: PNG_1PX });
    }
    expect(content.map((b) => b['text'] ?? b['type'])).toEqual([
      'Classify this diff.',
      '[Image 1: baseline]',
      'image',
      '[Image 2: current]',
      'image',
      '[Image 3: diff]',
      'image',
    ]);
  });

  it('keeps a plain string message when there are no images', async () => {
    const { client, params } = anthropicFake();
    await new LlmClient({ client }).call({ systemPrompt: 's', userPrompt: 'u' });
    expect(params[0]!['messages']).toEqual([{ role: 'user', content: 'u' }]);
  });
});

describe('OpenAI client — image content blocks', () => {
  it('sends each image as an image_url data: URL after its label', async () => {
    const { client, params } = openaiFake();
    // Chat Completions (GPT-4 family); the Responses path is covered in openai-client.test.ts.
    await new OpenAiClient({ client, defaultModel: 'gpt-4o' }).call(opts);
    const user = (params[0]!['messages'] as Array<Record<string, any>>).find(
      (m) => m['role'] === 'user',
    )!;
    const content = user['content'] as Array<Record<string, any>>;
    expect(content[0]).toEqual({ type: 'text', text: 'Classify this diff.' });
    const imageBlocks = content.filter((b) => b['type'] === 'image_url');
    expect(imageBlocks).toHaveLength(3);
    for (const b of imageBlocks) {
      expect(b['image_url']).toEqual({ url: `data:image/png;base64,${PNG_1PX}`, detail: 'high' });
    }
  });

  it('keeps a plain string user message when there are no images', async () => {
    const { client, params } = openaiFake();
    await new OpenAiClient({ client, defaultModel: 'gpt-4o' }).call({
      systemPrompt: 's',
      userPrompt: 'u',
    });
    expect(params[0]!['messages'][1]).toEqual({ role: 'user', content: 'u' });
  });
});
