import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { RequirementsIntakeOutput } from '@qaira/shared';
import type { LlmCallOptions } from '../../../src/llm/types.js';
import { MockLlmClient, MockLlmFailure } from '../../../src/test-helpers/mock-llm-client.js';

const baseOpts: LlmCallOptions = {
  systemPrompt: 'You are a senior QA engineer.',
  userPrompt: 'Generate a DesignSpec.',
};

let llm: MockLlmClient;
afterEach(() => {
  llm?.reset();
});

describe('MockLlmClient — scripted mode', () => {
  it('returns queued responses in FIFO order', async () => {
    llm = new MockLlmClient();
    llm.enqueue(
      { output: 'first', usage: { inputTokens: 10, outputTokens: 5 } },
      { output: 'second' },
      { output: 'third' },
    );

    const a = await llm.call(baseOpts);
    const b = await llm.call(baseOpts);
    const c = await llm.call(baseOpts);

    expect(a.output).toBe('first');
    expect(b.output).toBe('second');
    expect(c.output).toBe('third');
  });

  it('queueResponses accepts an array (matches doc snippet)', async () => {
    llm = new MockLlmClient();
    llm.queueResponses([{ output: 'one' }, { output: 'two' }]);
    expect((await llm.call(baseOpts)).output).toBe('one');
    expect((await llm.call(baseOpts)).output).toBe('two');
  });

  it('fills in defaults for omitted response fields', async () => {
    llm = new MockLlmClient({ defaultModel: 'claude-sonnet-4-7' });
    llm.enqueue({}); // empty response
    const r = await llm.call(baseOpts);
    expect(r.output).toBe('');
    expect(r.toolCalls).toEqual([]);
    expect(r.model).toBe('claude-sonnet-4-7');
    expect(r.usage.inputTokens).toBeGreaterThan(0);
    expect(r.usage.outputTokens).toBeGreaterThan(0);
    expect(r.stopReason).toBe('end_turn');
    expect(r.costUsdCents).toBeGreaterThanOrEqual(1);
  });

  it('stop_reason defaults to tool_use when toolCalls present', async () => {
    llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [{ id: 'toolu_1', name: 'submit', input: { ok: true } }],
    });
    const r = await llm.call(baseOpts);
    expect(r.stopReason).toBe('tool_use');
  });

  it('explicit null stopReason is preserved', async () => {
    llm = new MockLlmClient();
    llm.enqueue({ stopReason: null });
    expect((await llm.call(baseOpts)).stopReason).toBeNull();
  });

  it('throws when queue is empty AND no defaultSchema is set', async () => {
    llm = new MockLlmClient();
    await expect(llm.call(baseOpts)).rejects.toThrow(/queue is empty/);
  });

  it('per-call latencyMs override is honoured', async () => {
    llm = new MockLlmClient();
    llm.enqueue({ latencyMs: 25 });
    const before = Date.now();
    const r = await llm.call(baseOpts);
    const elapsed = Date.now() - before;
    expect(r.latencyMs).toBe(25);
    expect(elapsed).toBeGreaterThanOrEqual(20);
  });
});

describe('MockLlmClient — schema-driven mode', () => {
  it('per-entry { fromSchema } generates a tool_use whose input parses against the schema', async () => {
    llm = new MockLlmClient();
    llm.enqueue({ fromSchema: RequirementsIntakeOutput });
    const r = await llm.call(baseOpts);

    expect(r.toolCalls).toHaveLength(1);
    expect(r.toolCalls[0]?.name).toBe('submit');
    expect(() => RequirementsIntakeOutput.parse(r.toolCalls[0]?.input)).not.toThrow();
  });

  it('uses opts.toolChoice.name as the tool_use name when applicable', async () => {
    llm = new MockLlmClient();
    llm.enqueue({ fromSchema: z.object({ x: z.string() }) });
    const r = await llm.call({
      ...baseOpts,
      toolChoice: { type: 'tool', name: 'create_defect' },
    });
    expect(r.toolCalls[0]?.name).toBe('create_defect');
  });

  it('per-entry toolName override beats opts.toolChoice', async () => {
    llm = new MockLlmClient();
    llm.enqueue({
      fromSchema: z.object({ x: z.string() }),
      toolName: 'override',
    });
    const r = await llm.call({
      ...baseOpts,
      toolChoice: { type: 'tool', name: 'submit' },
    });
    expect(r.toolCalls[0]?.name).toBe('override');
  });

  it('useSchemaDriven sets a default schema for empty-queue calls', async () => {
    llm = new MockLlmClient();
    llm.useSchemaDriven(RequirementsIntakeOutput);

    const r1 = await llm.call(baseOpts);
    const r2 = await llm.call(baseOpts);

    expect(() => RequirementsIntakeOutput.parse(r1.toolCalls[0]?.input)).not.toThrow();
    expect(() => RequirementsIntakeOutput.parse(r2.toolCalls[0]?.input)).not.toThrow();
  });

  it('queue takes precedence over defaultSchema', async () => {
    llm = new MockLlmClient({ defaultSchema: RequirementsIntakeOutput });
    llm.enqueue({ output: 'scripted-wins' });
    const r = await llm.call(baseOpts);
    expect(r.output).toBe('scripted-wins');
  });

  it('mixed queue: scripted, fromSchema, scripted', async () => {
    llm = new MockLlmClient();
    llm.enqueue(
      { output: 'first' },
      { fromSchema: z.object({ x: z.string() }) },
      { output: 'third' },
    );
    expect((await llm.call(baseOpts)).output).toBe('first');
    expect((await llm.call(baseOpts)).toolCalls[0]?.name).toBe('submit');
    expect((await llm.call(baseOpts)).output).toBe('third');
  });
});

describe('MockLlmClient — failure injection', () => {
  it('failNext throws MockLlmFailure with the right kind on the next call', async () => {
    llm = new MockLlmClient();
    llm.failNext({ kind: 'rate_limit' });
    await expect(llm.call(baseOpts)).rejects.toBeInstanceOf(MockLlmFailure);

    llm.failNext({ kind: 'timeout', message: 'slow' });
    try {
      await llm.call(baseOpts);
      expect.fail('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(MockLlmFailure);
      expect((err as MockLlmFailure).kind).toBe('timeout');
      expect((err as MockLlmFailure).message).toBe('slow');
    }
  });

  it('failures interleave with normal queue entries', async () => {
    llm = new MockLlmClient();
    llm.enqueue({ output: 'ok-1' });
    llm.failNext({ kind: 'server_error' });
    llm.enqueue({ output: 'ok-2' });

    expect((await llm.call(baseOpts)).output).toBe('ok-1');
    await expect(llm.call(baseOpts)).rejects.toBeInstanceOf(MockLlmFailure);
    expect((await llm.call(baseOpts)).output).toBe('ok-2');
  });

  it('default failure messages are non-empty for every kind', () => {
    for (const kind of [
      'rate_limit',
      'timeout',
      'auth',
      'invalid_request',
      'server_error',
      'network',
    ] as const) {
      const err = new MockLlmFailure(kind);
      expect(err.message.length).toBeGreaterThan(0);
      expect(err.kind).toBe(kind);
    }
  });

  it('aborted signal at call time throws timeout-kind failure', async () => {
    llm = new MockLlmClient();
    llm.enqueue({ output: 'should-not-arrive' });
    const ac = new AbortController();
    ac.abort();
    await expect(llm.call({ ...baseOpts, signal: ac.signal })).rejects.toMatchObject({
      kind: 'timeout',
    });
  });
});

describe('MockLlmClient — introspection', () => {
  it('records every call with opts and result', async () => {
    llm = new MockLlmClient();
    llm.enqueue({ output: 'a' }, { output: 'b' });

    expect(llm.callCount()).toBe(0);
    await llm.call({ systemPrompt: 'sys-1', userPrompt: 'user-1' });
    await llm.call({ systemPrompt: 'sys-2', userPrompt: 'user-2' });
    expect(llm.callCount()).toBe(2);

    const all = llm.allCalls();
    expect(all[0]?.opts.systemPrompt).toBe('sys-1');
    expect(all[1]?.opts.userPrompt).toBe('user-2');
    expect(all[0]?.result?.output).toBe('a');
  });

  it('lastCall and last*Prompt expose the most recent invocation', async () => {
    llm = new MockLlmClient();
    llm.enqueue({}, {});
    await llm.call({ systemPrompt: 'first-sys', userPrompt: 'first-user' });
    await llm.call({ systemPrompt: 'last-sys', userPrompt: 'last-user' });

    expect(llm.lastCall()?.opts.systemPrompt).toBe('last-sys');
    expect(llm.lastSystemPrompt()).toBe('last-sys');
    expect(llm.lastUserPrompt()).toBe('last-user');
  });

  it('records errors on the call entry when failures occur', async () => {
    llm = new MockLlmClient();
    llm.failNext({ kind: 'auth' });
    await expect(llm.call(baseOpts)).rejects.toBeInstanceOf(MockLlmFailure);

    const last = llm.lastCall();
    expect(last?.error).toBeInstanceOf(MockLlmFailure);
    expect(last?.result).toBeUndefined();
  });

  it('callsByTool filters by tool_use name', async () => {
    llm = new MockLlmClient();
    llm.enqueue(
      { toolCalls: [{ id: 't1', name: 'submit', input: {} }] },
      { toolCalls: [{ id: 't2', name: 'create_defect', input: {} }] },
      { toolCalls: [{ id: 't3', name: 'submit', input: {} }] },
    );
    await llm.call(baseOpts);
    await llm.call(baseOpts);
    await llm.call(baseOpts);

    expect(llm.callsByTool('submit')).toHaveLength(2);
    expect(llm.callsByTool('create_defect')).toHaveLength(1);
    expect(llm.callsByTool('nonexistent')).toHaveLength(0);
  });

  it('queueLength reports remaining entries', async () => {
    llm = new MockLlmClient();
    llm.enqueue({}, {}, {});
    expect(llm.queueLength()).toBe(3);
    await llm.call(baseOpts);
    expect(llm.queueLength()).toBe(2);
  });

  it('reset clears queue + recorded calls', async () => {
    llm = new MockLlmClient();
    llm.enqueue({});
    await llm.call(baseOpts);
    llm.enqueue({}, {});
    llm.reset();
    expect(llm.callCount()).toBe(0);
    expect(llm.queueLength()).toBe(0);
  });
});

describe('MockLlmClient — usage + cost', () => {
  it('default usage produces a non-zero cost', async () => {
    llm = new MockLlmClient();
    llm.enqueue({});
    const r = await llm.call(baseOpts);
    expect(r.costUsdCents).toBeGreaterThan(0);
  });

  it('respects supplied cache tokens', async () => {
    llm = new MockLlmClient();
    llm.enqueue({
      usage: { inputTokens: 100, outputTokens: 50, cacheReadTokens: 1000 },
    });
    const r = await llm.call(baseOpts);
    expect(r.usage.cacheReadTokens).toBe(1000);
  });
});
