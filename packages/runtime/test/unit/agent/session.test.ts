/**
 * Agent core ticket A3: the agent loop, driven by a scripted model.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { LlmError, ulid } from '@qaira/shared';
import { ToolRegistry } from '../../../src/agent/registry.js';
import { AgentSession, type AgentEvent } from '../../../src/agent/session.js';
import type { AgentTool, PermissionBroker } from '../../../src/agent/types.js';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import type { LlmClientLike } from '../../../src/llm/types.js';
import { Storage } from '../../../src/storage/db.js';
import { MockLlmClient } from '../../../src/test-helpers/mock-llm-client.js';

let storage: Storage;
let audit: AuditLogger;
let workflowId: string;

beforeEach(() => {
  storage = Storage.open(':memory:');
  audit = new AuditLogger(storage.db);
  workflowId = ulid();
  storage.db
    .prepare(
      `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'agent', '{}', 'created', 'LITE', 'running', ?, ?)`,
    )
    .run(workflowId, '2026-10-26T00:00:00Z', '2026-10-26T00:00:00Z');
});
afterEach(() => storage.close());

const readTest: AgentTool<{ path: string }, string> = {
  name: 'read_file',
  description: 'Read a project file.',
  input: z.object({ path: z.string() }),
  permission: 'read',
  timeoutMs: 5_000,
  summarize: (i) => `Read ${i.path}`,
  run: async (i) => `contents of ${i.path}`,
  present: (o) => ({ content: o }),
};

const allowAll: PermissionBroker = { decide: async () => ({ allowed: true }) };

function session(
  llm: LlmClientLike,
  extra: { tools?: AgentTool<never, unknown>[]; broker?: PermissionBroker; limits?: object } = {},
  events: AgentEvent[] = [],
): AgentSession {
  const registry = new ToolRegistry();
  for (const t of extra.tools ?? [readTest as never]) registry.register(t);
  return new AgentSession({
    llm,
    registry,
    broker: extra.broker ?? allowAll,
    systemPrompt: 'You are Qaira.',
    projectRoot: '/project',
    workflowId,
    auditLogger: audit,
    db: storage.db,
    ...(extra.limits !== undefined ? { limits: extra.limits } : {}),
    onEvent: (e) => events.push(e),
  });
}

const callTool = (id: string, path = 'tests/login.spec.ts') => ({
  toolCalls: [{ id, name: 'read_file', input: { path } }],
});

function events(rows: AgentEvent[]): string[] {
  return rows
    .filter((e) => e.type !== 'text_delta')
    .map((e) => (e.type === 'tool_result' ? `tool_result:${e.report.outcome}` : e.type));
}

describe('AgentSession', () => {
  it('answers without tools in one step and audits the model call with its cost', async () => {
    const llm = new MockLlmClient().enqueue({ output: 'Hello, I am Qaira.' });
    const r = await session(llm).send('Who are you?');
    expect(r).toMatchObject({ stopReason: 'end_turn', text: 'Hello, I am Qaira.', steps: 1 });
    const row = storage.db
      .prepare(
        "SELECT model_call_json FROM audit_log WHERE workflow_id = ? AND event = 'model.called'",
      )
      .get(workflowId) as { model_call_json: string };
    expect(JSON.parse(row.model_call_json)).toMatchObject({ costUsdCents: expect.any(Number) });
  });

  it('runs requested tools, feeds back the results and continues to an answer', async () => {
    const llm = new MockLlmClient().enqueue(
      { output: 'Let me read it.', ...callTool('call_1') },
      { output: 'The test checks the dashboard.' },
    );
    const seen: AgentEvent[] = [];
    const s = session(llm, {}, seen);
    const r = await s.send('What does the login test check?');
    expect(r).toMatchObject({
      stopReason: 'end_turn',
      steps: 2,
      text: 'The test checks the dashboard.',
    });
    expect(r.toolCalls.map((c) => c.outcome)).toEqual(['ok']);
    expect(events(seen)).toEqual([
      'model_call',
      'tool_call',
      'tool_result:ok',
      'model_call',
      'turn_finished',
    ]);
    // The second model call saw the tool result.
    const second = llm.allCalls()[1]!.opts.messages!;
    expect(second.at(-1)).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', toolCallId: 'call_1', content: 'contents of tests/login.spec.ts' },
      ],
    });
    expect(llm.allCalls()[0]!.opts).toMatchObject({
      cache: true,
      toolChoice: { type: 'auto' },
      tools: [expect.objectContaining({ name: 'read_file' })],
    });
  });

  it('stops at the step limit and says how to continue', async () => {
    const llm = new MockLlmClient();
    for (let i = 0; i < 5; i++) llm.enqueue(callTool(`call_${i}`));
    const r = await session(llm, { limits: { maxStepsPerTurn: 3 } }).send('Loop forever');
    expect(r).toMatchObject({ stopReason: 'step_limit', steps: 3 });
    expect(r.detail).toMatch(/agent\.maxStepsPerTurn/);
    expect(llm.callCount()).toBe(3);
  });

  it('enforces the session budget across turns and audits the breach', async () => {
    const llm = new MockLlmClient().enqueue({ output: 'one' }, { output: 'two' }, { output: 'x' });
    const s = session(llm, { limits: { maxCallsPerSession: 2 } });
    expect((await s.send('first')).stopReason).toBe('end_turn');
    expect((await s.send('second')).stopReason).toBe('end_turn');
    const third = await s.send('third');
    expect(third.stopReason).toBe('budget');
    expect(third.detail).toMatch(/agent\.maxCallsPerSession/);
    expect(llm.callCount()).toBe(2);
    const breaches = storage.db
      .prepare(
        "SELECT COUNT(*) AS n FROM audit_log WHERE workflow_id = ? AND event = 'workflow.cost_cap_exceeded'",
      )
      .get(workflowId) as { n: number };
    expect(breaches.n).toBe(1);
  });

  it('does not run the rest of a reply’s tool calls once the budget is spent', async () => {
    const llm = new MockLlmClient().enqueue(
      {
        toolCalls: [
          { id: 'a', name: 'read_file', input: { path: 'a' } },
          { id: 'b', name: 'read_file', input: { path: 'b' } },
        ],
        usage: { inputTokens: 1_000_000, outputTokens: 1_000_000 },
      },
      { output: 'x' },
    );
    const s = session(llm, { limits: { maxCostUsdCents: 1 } });
    const r = await s.send('go');
    expect(r.toolCalls).toHaveLength(0);
    const results = s.messages.at(-1)!.content;
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({
      type: 'tool_result',
      content: 'Not run: the session budget is used up.',
    });
    expect(r.stopReason).toBe('budget');
  });

  it('reset forgets the conversation but keeps counting the budget', async () => {
    const llm = new MockLlmClient().enqueue({ output: 'one' }, { output: 'x' });
    const s = session(llm, { limits: { maxCallsPerSession: 1 } });
    await s.send('first');
    expect(s.messages.length).toBeGreaterThan(0);
    s.reset();
    expect(s.messages).toEqual([]);
    expect((await s.send('second')).stopReason).toBe('budget');
  });

  it('gives every tool call a result when the user cancels part-way, then stops', async () => {
    const controller = new AbortController();
    const slow: AgentTool<{ path: string }, string> = {
      ...readTest,
      run: () =>
        new Promise((_resolve, reject) => {
          setTimeout(() => controller.abort(), 10);
          controller.signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    };
    const llm = new MockLlmClient().enqueue({
      toolCalls: [
        { id: 'a', name: 'read_file', input: { path: 'a.ts' } },
        { id: 'b', name: 'read_file', input: { path: 'b.ts' } },
      ],
    });
    const s = session(llm, { tools: [slow as never] });
    const r = await s.send('Read both', controller.signal);
    expect(r.stopReason).toBe('cancelled');
    expect(r.toolCalls.map((c) => c.outcome)).toEqual(['cancelled', 'cancelled']);
    const last = s.messages.at(-1)!;
    expect(last.content.map((p) => (p.type === 'tool_result' ? p.toolCallId : p.type))).toEqual([
      'a',
      'b',
    ]);
    // The next message joins that user turn rather than adding a second one.
    llm.enqueue({ output: 'OK.' });
    await s.send('Never mind');
    const sent = llm.lastCall()!.opts.messages!;
    expect(sent.filter((m) => m.role === 'user')).toHaveLength(2);
    expect(sent.at(-1)!.content.at(-1)).toEqual({ type: 'text', text: 'Never mind' });
  });

  it('lets the model see a refusal and carry on', async () => {
    const llm = new MockLlmClient().enqueue(callTool('call_1'), {
      output: 'I was not allowed to read it, so here is what I know.',
    });
    const r = await session(llm, {
      broker: { decide: async () => ({ allowed: false, reason: 'the user declined' }) },
    }).send('Read the test');
    expect(r.stopReason).toBe('end_turn');
    expect(r.toolCalls[0]).toMatchObject({ outcome: 'denied' });
    expect(llm.lastCall()!.opts.messages!.at(-1)!.content[0]).toMatchObject({
      type: 'tool_result',
      content: 'Not permitted: the user declined',
      isError: true,
    });
  });

  it('ends the turn with the reason when the model call fails', async () => {
    const rejected: LlmClientLike = {
      call: async () => {
        throw new LlmError({ code: 'qaira.llm.api_key_rejected', message: 'API key rejected' });
      },
    };
    expect(await session(rejected).send('hi')).toMatchObject({
      stopReason: 'error',
      detail: 'API key rejected',
      steps: 0,
    });
    const unreachable: LlmClientLike = {
      call: async () => {
        throw new LlmError({
          code: 'qaira.llm.provider_unreachable',
          message: 'Could not reach Anthropic (api.anthropic.com): Connection error.',
        });
      },
    };
    expect((await session(unreachable).send('hi')).detail).toMatch(/api\.anthropic\.com/);
  });
});
