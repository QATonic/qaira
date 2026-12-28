/**
 * Provider-neutral helpers for multi-turn conversations (agent sessions,
 * Qaira 0.2). Each client converts `LlmMessage`s to its own wire format and
 * returns the model's turn as an `LlmMessage` through `assistantMessage`.
 */
import type { LlmContentPart, LlmMessage, ToolCall } from './types.js';

/**
 * The model's turn as a message: its text (if any), then its tool calls.
 *
 * @param output Concatenated assistant text.
 * @param toolCalls Tool calls in the order the model made them.
 * @param providerData The provider's own representation, for exact replay.
 */
export function assistantMessageFrom(
  output: string,
  toolCalls: readonly ToolCall[],
  providerData?: LlmMessage['providerData'],
): LlmMessage {
  const content: LlmContentPart[] = [];
  if (output.length > 0) content.push({ type: 'text', text: output });
  for (const call of toolCalls) {
    content.push({ type: 'tool_call', id: call.id, name: call.name, input: call.input });
  }
  return { role: 'assistant', content, ...(providerData !== undefined ? { providerData } : {}) };
}

/**
 * A user message's parts with tool results first: providers require the
 * results of the previous turn's tool calls before any new text.
 */
export function toolResultsFirst(parts: readonly LlmContentPart[]): LlmContentPart[] {
  return [
    ...parts.filter((p) => p.type === 'tool_result'),
    ...parts.filter((p) => p.type !== 'tool_result'),
  ];
}
