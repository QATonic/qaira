#!/usr/bin/env node
// Live probe for the agent core's conversation API (Qaira 0.2, ticket A1):
// a real two-turn exchange in which the model calls a tool, receives its
// result, and answers from it. Proves the multi-turn wire format on a provider.
//
//   pnpm build
//   ANTHROPIC_API_KEY=… node scripts/probe-agent-conversation.mjs --provider=anthropic
//   OPENAI_API_KEY=…    node scripts/probe-agent-conversation.mjs --provider=openai
//
// Costs well under a cent per run. Prints no key material.
import { createLlmClient } from '../packages/runtime/dist/index.js';

const provider = (
  process.argv.find((a) => a.startsWith('--provider=')) ?? '--provider=anthropic'
).split('=')[1];
const model = process.argv.find((a) => a.startsWith('--model='))?.split('=')[1];

const llm = createLlmClient({ provider, ...(model !== undefined ? { model } : {}) });
const tools = [
  {
    name: 'read_file',
    description: 'Read a file from the project and return its contents.',
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string', description: 'Project-relative path' } },
      required: ['path'],
      additionalProperties: false,
    },
  },
];
const systemPrompt =
  'You are Qaira, a QA engineer. Use the read_file tool to look at files before answering.';
const messages = [
  {
    role: 'user',
    content: [{ type: 'text', text: 'Which URL does tests/login.spec.ts expect after sign-in?' }],
  },
];

const first = await llm.call({
  systemPrompt,
  userPrompt: '',
  messages,
  tools,
  toolChoice: { type: 'auto' },
  maxTokens: 1024,
  cache: true,
});
const call = first.toolCalls[0];
if (call === undefined) {
  console.error(`FAIL: no tool call on turn 1 (stop: ${first.stopReason}): ${first.output}`);
  process.exit(1);
}
process.stdout.write(`turn 1: ${call.name}(${JSON.stringify(call.input)})
`);

messages.push(first.assistantMessage, {
  role: 'user',
  content: [
    {
      type: 'tool_result',
      toolCallId: call.id,
      content:
        "test('sign in', async ({ page }) => {\n  await page.goto('/login');\n" +
        "  await page.getByRole('button', { name: 'Sign in' }).click();\n" +
        "  await expect(page).toHaveURL('/dashboard/overview');\n});",
    },
  ],
});
let streamed = '';
const second = await llm.call({
  systemPrompt,
  userPrompt: '',
  messages,
  tools,
  toolChoice: { type: 'auto' },
  maxTokens: 1024,
  cache: true,
  onText: (d) => {
    streamed += d;
  },
});
process.stdout.write(`turn 2 (${second.stopReason}): ${second.output.trim().slice(0, 200)}
`);
const ok =
  second.toolCalls.length === 0 &&
  second.output.includes('/dashboard/overview') &&
  streamed === second.output;
const cents = first.costUsdCents + second.costUsdCents;
process.stdout.write(
  `${ok ? 'PASS' : 'FAIL'} — ${first.model}, ${cents}¢` +
    (second.usage.cacheReadTokens
      ? `, ${second.usage.cacheReadTokens} tokens read from cache`
      : '') +
    '\n',
);
process.exit(ok ? 0 : 1);
