import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ulid } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import type { LlmCallOptions, LlmClientLike } from '../../../src/llm/types.js';
import { SkillError } from '../../../src/skills/errors.js';
import { SkillRunner } from '../../../src/skills/runner.js';
import type { Skill, SkillContext } from '../../../src/skills/types.js';
import { Storage } from '../../../src/storage/db.js';
import { MockLlmClient } from '../../../src/test-helpers/mock-llm-client.js';

let storage: Storage;
let logger: AuditLogger;
let workflowId: string;

beforeEach(() => {
  storage = Storage.open(':memory:');
  workflowId = ulid();
  storage.db
    .prepare(
      `INSERT INTO workflows
        (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'test', '{}', 'created', 'LITE', 'running', ?, ?)`,
    )
    .run(workflowId, '2026-05-04T00:00:00Z', '2026-05-04T00:00:00Z');
  logger = new AuditLogger(storage.db);
});

afterEach(() => {
  storage.close();
});

// A "hello world" toy skill — the BuildPlan W2-T3 exit criterion.
const HelloInput = z.object({ name: z.string() });
const HelloOutput = z.object({
  greeting: z.string(),
  selfReportedConfidence: z.number().min(0).max(1),
});

function helloSkill(
  overrides: Partial<Skill<z.infer<typeof HelloInput>, z.infer<typeof HelloOutput>>> = {},
): Skill<z.infer<typeof HelloInput>, z.infer<typeof HelloOutput>> {
  return {
    id: 'hello.world',
    phase: 'REQUIREMENTS',
    description: 'A toy skill for tests',
    modelTier: 2,
    inputSchema: HelloInput,
    outputSchema: HelloOutput,
    allowedTools: [],
    systemPrompt: () => 'You greet people.',
    userPrompt: (_ctx, input) => `Greet ${input.name}.`,
    confidenceFn: (output) => output.selfReportedConfidence,
    ...overrides,
  };
}

function makeCtx(llm: LlmClientLike, opts: Partial<SkillContext> = {}): SkillContext {
  return {
    workflowId,
    projectMemory: '',
    prior: {},
    auditLogger: logger,
    llm,
    ...opts,
  };
}

function eventsForSkill(skillId: string): string[] {
  return (
    storage.db
      .prepare('SELECT event FROM audit_log WHERE skill_id = ? ORDER BY id')
      .all(skillId) as Array<{ event: string }>
  ).map((r) => r.event);
}

describe('SkillRunner — happy path', () => {
  it('runs the toy hello.world skill end-to-end (BuildPlan exit criterion)', async () => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [
        {
          id: 'toolu_1',
          name: 'submit',
          input: { greeting: 'Hello, world!', selfReportedConfidence: 0.95 },
        },
      ],
    });

    const runner = new SkillRunner();
    const result = await runner.run(helloSkill(), makeCtx(llm), { name: 'world' });

    expect(result.output.greeting).toBe('Hello, world!');
    expect(result.confidence).toBe(0.95);
    expect(result.modelMeta.retries).toBe(0);
  });

  it('emits skill.invoked, model.called, skill.completed in order', async () => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [
        {
          id: 't',
          name: 'submit',
          input: { greeting: 'hi', selfReportedConfidence: 0.9 },
        },
      ],
    });

    const runner = new SkillRunner();
    await runner.run(helloSkill(), makeCtx(llm), { name: 'a' });

    const events = eventsForSkill('hello.world');
    expect(events).toEqual(['skill.invoked', 'model.called', 'skill.completed']);
  });

  it('records ModelCall details on the model.called audit entry', async () => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [
        {
          id: 't',
          name: 'submit',
          input: { greeting: 'hi', selfReportedConfidence: 0.9 },
        },
      ],
      usage: { inputTokens: 250, outputTokens: 90 },
      latencyMs: 12,
      model: 'claude-sonnet-4-7',
    });
    const runner = new SkillRunner();
    await runner.run(helloSkill(), makeCtx(llm), { name: 'x' });

    const row = storage.db
      .prepare('SELECT model_call_json FROM audit_log WHERE event = ?')
      .get('model.called') as { model_call_json: string };
    const mc = JSON.parse(row.model_call_json) as Record<string, unknown>;
    expect(mc['model']).toBe('claude-sonnet-4-7');
    expect(mc['inputTokens']).toBe(250);
    expect(mc['outputTokens']).toBe(90);
    expect(mc['retries']).toBe(0);
    expect(mc['latencyMs']).toBe(12);
    expect(typeof mc['costUsdCents']).toBe('number');
  });

  it('records confidence in the skill.completed payload', async () => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [
        {
          id: 't',
          name: 'submit',
          input: { greeting: 'hi', selfReportedConfidence: 0.77 },
        },
      ],
    });
    await new SkillRunner().run(helloSkill(), makeCtx(llm), { name: 'x' });

    const row = storage.db
      .prepare('SELECT payload_json FROM audit_log WHERE event = ?')
      .get('skill.completed') as { payload_json: string };
    expect((JSON.parse(row.payload_json) as { confidence: number }).confidence).toBe(0.77);
  });

  it('passes input + modelMeta into the confidence function', async () => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [
        {
          id: 't',
          name: 'submit',
          input: { greeting: 'hi Alice', selfReportedConfidence: 0.8 },
        },
      ],
      usage: { inputTokens: 100, outputTokens: 20 },
    });
    let seenInputName: string | undefined;
    let seenRetries: number | undefined;
    const skill = helloSkill({
      confidenceFn: (output, ctx) => {
        seenInputName = ctx.input.name;
        seenRetries = ctx.modelMeta.retries;
        return output.selfReportedConfidence;
      },
    });
    await new SkillRunner().run(skill, makeCtx(llm), { name: 'Alice' });
    expect(seenInputName).toBe('Alice');
    expect(seenRetries).toBe(0);
  });

  it('clamps a confidenceFn that returns out-of-range values', async () => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [
        {
          id: 't',
          name: 'submit',
          input: { greeting: 'hi', selfReportedConfidence: 0.5 },
        },
      ],
    });
    const skill = helloSkill({ confidenceFn: () => 99 });
    const result = await new SkillRunner().run(skill, makeCtx(llm), { name: 'x' });
    expect(result.confidence).toBe(1);
  });

  it('falls back to 0.5 + clamps when confidenceFn throws', async () => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [
        {
          id: 't',
          name: 'submit',
          input: { greeting: 'hi', selfReportedConfidence: 0.5 },
        },
      ],
    });
    const skill = helloSkill({
      confidenceFn: () => {
        throw new Error('boom');
      },
    });
    const result = await new SkillRunner().run(skill, makeCtx(llm), { name: 'x' });
    expect(result.confidence).toBe(0.5);
  });
});

describe('SkillRunner — input validation', () => {
  it('throws SkillError(qaira.skill.invalid_input) without calling the LLM', async () => {
    const llm = new MockLlmClient();
    // Note: NOT queueing anything — we want the LLM never invoked.
    await expect(
      new SkillRunner().run(helloSkill(), makeCtx(llm), { name: 42 }),
    ).rejects.toMatchObject({ code: 'qaira.skill.invalid_input' });
    expect(llm.callCount()).toBe(0);
  });

  it('does not emit skill.invoked when input is invalid', async () => {
    const llm = new MockLlmClient();
    try {
      await new SkillRunner().run(helloSkill(), makeCtx(llm), { name: 42 });
    } catch {
      /* expected */
    }
    expect(eventsForSkill('hello.world')).toEqual([]);
  });
});

describe('SkillRunner — output validation retry', () => {
  it('retries on ZodError and succeeds on the second attempt', async () => {
    const llm = new MockLlmClient();
    // First response: missing required field -> ZodError
    llm.enqueue({
      toolCalls: [{ id: 't1', name: 'submit', input: { greeting: 'hi' } }],
    });
    // Second response: well-formed
    llm.enqueue({
      toolCalls: [
        {
          id: 't2',
          name: 'submit',
          input: { greeting: 'hello', selfReportedConfidence: 0.9 },
        },
      ],
    });

    const result = await new SkillRunner().run(helloSkill(), makeCtx(llm), { name: 'x' });
    expect(result.output.greeting).toBe('hello');
    expect(result.modelMeta.retries).toBe(1);
    expect(llm.callCount()).toBe(2);

    // skill.retry was emitted between the two model.called events.
    const events = eventsForSkill('hello.world');
    expect(events).toEqual([
      'skill.invoked',
      'model.called',
      'skill.retry',
      'model.called',
      'skill.completed',
    ]);
  });

  it('appends the previous validation error to the user prompt on retry', async () => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [{ id: 't1', name: 'submit', input: { greeting: 'hi' } }],
    });
    llm.enqueue({
      toolCalls: [
        {
          id: 't2',
          name: 'submit',
          input: { greeting: 'fixed', selfReportedConfidence: 0.8 },
        },
      ],
    });

    await new SkillRunner().run(helloSkill(), makeCtx(llm), { name: 'x' });
    const calls = llm.allCalls();
    expect(calls[0]?.opts.userPrompt).not.toContain('failed schema validation');
    expect(calls[1]?.opts.userPrompt).toContain('failed schema validation');
    expect(calls[1]?.opts.userPrompt).toContain('selfReportedConfidence');
  });

  it('throws qaira.skill.max_retries_exceeded after exhausting maxRetries', async () => {
    const llm = new MockLlmClient();
    // Three bad responses; default maxRetries = 2 means 3 attempts total.
    for (let i = 0; i < 3; i++) {
      llm.enqueue({
        toolCalls: [{ id: `t${i}`, name: 'submit', input: { greeting: 'hi' } }],
      });
    }

    await expect(
      new SkillRunner().run(helloSkill(), makeCtx(llm), { name: 'x' }),
    ).rejects.toMatchObject({ code: 'qaira.skill.max_retries_exceeded' });
    expect(llm.callCount()).toBe(3);

    const events = eventsForSkill('hello.world');
    expect(events).toContain('skill.failed');
    expect(events.filter((e) => e === 'skill.retry')).toHaveLength(2);
    expect(events.filter((e) => e === 'model.called')).toHaveLength(3);
  });

  it('respects a custom maxRetries setting', async () => {
    const llm = new MockLlmClient();
    // 5 bad responses; maxRetries = 4 -> 5 attempts.
    for (let i = 0; i < 5; i++) {
      llm.enqueue({
        toolCalls: [{ id: `t${i}`, name: 'submit', input: { greeting: 'hi' } }],
      });
    }
    await expect(
      new SkillRunner().run(helloSkill({ maxRetries: 4 }), makeCtx(llm), { name: 'x' }),
    ).rejects.toMatchObject({ code: 'qaira.skill.max_retries_exceeded' });
    expect(llm.callCount()).toBe(5);
  });

  it('surfaces a clear output_truncated error on stopReason=max_tokens (no Zod confusion)', async () => {
    const llm = new MockLlmClient();
    // Both attempts are truncated (partial/empty submit input + max_tokens).
    for (let i = 0; i < 3; i++) {
      llm.enqueue({
        stopReason: 'max_tokens',
        toolCalls: [{ id: `t${i}`, name: 'submit', input: {} }],
      });
    }
    await expect(
      new SkillRunner().run(helloSkill(), makeCtx(llm), { name: 'x' }),
    ).rejects.toMatchObject({ code: 'qaira.skill.output_truncated' });
    const events = eventsForSkill('hello.world');
    expect(events).toContain('skill.failed');
  });

  it('retries a truncated response and succeeds when the next is complete', async () => {
    const llm = new MockLlmClient();
    llm.enqueue({
      stopReason: 'max_tokens',
      toolCalls: [{ id: 't0', name: 'submit', input: {} }],
    });
    llm.enqueue({
      stopReason: 'tool_use',
      toolCalls: [
        { id: 't1', name: 'submit', input: { greeting: 'Hello!', selfReportedConfidence: 0.9 } },
      ],
    });
    const result = await new SkillRunner().run(helloSkill(), makeCtx(llm), { name: 'x' });
    expect(result.output.greeting).toBe('Hello!');
    expect(llm.callCount()).toBe(2);
  });

  it('escalates the output-token budget on a truncation-retry', async () => {
    // A large suite can exceed the default 16k output cap; retrying at the
    // SAME cap just truncates again — the retry must request more tokens.
    // Calls stream (live test H1), so the SDK's ~21k non-streaming limit no
    // longer applies: 16_384 doubles to 32_768.
    const llm = new MockLlmClient();
    llm.enqueue({
      stopReason: 'max_tokens',
      toolCalls: [{ id: 't0', name: 'submit', input: {} }],
    });
    llm.enqueue({
      stopReason: 'tool_use',
      toolCalls: [
        { id: 't1', name: 'submit', input: { greeting: 'Hello!', selfReportedConfidence: 0.9 } },
      ],
    });
    await new SkillRunner().run(helloSkill(), makeCtx(llm), { name: 'x' });
    const calls = llm.allCalls();
    expect(calls).toHaveLength(2);
    expect(calls[0]?.opts.maxTokens).toBe(16_384);
    expect(calls[1]?.opts.maxTokens).toBe(32_768);
  });

  it('never escalates the budget past the 32_768 ceiling', async () => {
    const llm = new MockLlmClient();
    // helloSkill defaults to maxRetries=2 → 3 attempts; make all truncate.
    for (let i = 0; i < 3; i++) {
      llm.enqueue({
        stopReason: 'max_tokens',
        toolCalls: [{ id: `t${i}`, name: 'submit', input: {} }],
      });
    }
    await expect(
      new SkillRunner().run(helloSkill(), makeCtx(llm), { name: 'x' }),
    ).rejects.toMatchObject({ code: 'qaira.skill.output_truncated' });
    expect(llm.allCalls().map((c) => c.opts.maxTokens)).toEqual([16_384, 32_768, 32_768]);
  });

  it('does NOT escalate the budget on a non-truncation (validation) retry', async () => {
    // A Zod-validation retry is not a size problem — the budget should stay
    // at the default so we don't over-reserve tokens for a schema fix.
    const llm = new MockLlmClient();
    llm.enqueue({
      stopReason: 'tool_use',
      toolCalls: [{ id: 't0', name: 'submit', input: { selfReportedConfidence: 0.9 } }], // missing greeting → Zod fail
    });
    llm.enqueue({
      stopReason: 'tool_use',
      toolCalls: [
        { id: 't1', name: 'submit', input: { greeting: 'Hello!', selfReportedConfidence: 0.9 } },
      ],
    });
    await new SkillRunner().run(helloSkill(), makeCtx(llm), { name: 'x' });
    const calls = llm.allCalls();
    expect(calls[0]?.opts.maxTokens).toBe(16_384);
    expect(calls[1]?.opts.maxTokens).toBe(16_384);
  });
});

describe('SkillRunner — LLM error handling', () => {
  it('emits model.failed + skill.failed and bubbles the error unchanged', async () => {
    const llm = new MockLlmClient();
    llm.failNext({ kind: 'rate_limit', message: 'too many' });

    await expect(new SkillRunner().run(helloSkill(), makeCtx(llm), { name: 'x' })).rejects.toThrow(
      /too many/,
    );

    const events = eventsForSkill('hello.world');
    expect(events).toEqual(['skill.invoked', 'model.failed', 'skill.failed']);
  });

  it('does not retry on LLM errors (only output ZodError retries)', async () => {
    const llm = new MockLlmClient();
    llm.failNext({ kind: 'server_error' });
    llm.enqueue({
      toolCalls: [
        {
          id: 't',
          name: 'submit',
          input: { greeting: 'hi', selfReportedConfidence: 0.9 },
        },
      ],
    });

    await expect(
      new SkillRunner().run(helloSkill(), makeCtx(llm), { name: 'x' }),
    ).rejects.toBeDefined();
    expect(llm.callCount()).toBe(1); // failed and bubbled — no retry consumed the queued ok response
  });

  it('throws SkillError(no_submit_tool_call) when the model returns no submit tool', async () => {
    const llm = new MockLlmClient();
    llm.enqueue({ output: 'just text, no tool', toolCalls: [] });

    await expect(
      new SkillRunner().run(helloSkill(), makeCtx(llm), { name: 'x' }),
    ).rejects.toMatchObject({ code: 'qaira.skill.no_submit_tool_call' });
    expect(eventsForSkill('hello.world')).toContain('skill.failed');
  });
});

describe('SkillRunner — request composition', () => {
  it('passes the synthetic submit tool with toolChoice forcing it', async () => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [
        {
          id: 't',
          name: 'submit',
          input: { greeting: 'hi', selfReportedConfidence: 0.9 },
        },
      ],
    });
    await new SkillRunner().run(helloSkill(), makeCtx(llm), { name: 'x' });

    const call = llm.lastCall();
    expect(call?.opts.tools).toHaveLength(1);
    expect(call?.opts.tools?.[0]?.name).toBe('submit');
    expect(call?.opts.toolChoice).toEqual({ type: 'tool', name: 'submit' });
    // Description echoed on the tool.
    expect(call?.opts.tools?.[0]?.description).toBe('A toy skill for tests');
  });

  it('uses tier-appropriate temperature', async () => {
    const llm = new MockLlmClient();
    const ok = (): LlmCallOptions => ({
      systemPrompt: '',
      userPrompt: '',
    });
    void ok;

    // Tier 1 = 0.2
    llm.enqueue({
      toolCalls: [
        {
          id: 't',
          name: 'submit',
          input: { greeting: 'hi', selfReportedConfidence: 0.9 },
        },
      ],
    });
    await new SkillRunner().run(helloSkill({ modelTier: 1 }), makeCtx(llm), { name: 'a' });
    expect(llm.lastCall()?.opts.temperature).toBe(0.2);

    // Tier 3 = 0.1
    llm.enqueue({
      toolCalls: [
        {
          id: 't',
          name: 'submit',
          input: { greeting: 'hi', selfReportedConfidence: 0.9 },
        },
      ],
    });
    await new SkillRunner().run(helloSkill({ modelTier: 3 }), makeCtx(llm), { name: 'b' });
    expect(llm.lastCall()?.opts.temperature).toBe(0.1);
  });

  it("uses a skill's own temperature over the tier default, including 0", async () => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [
        { id: 't', name: 'submit', input: { greeting: 'hi', selfReportedConfidence: 0.9 } },
      ],
    });
    await new SkillRunner().run(helloSkill({ modelTier: 2, temperature: 0 }), makeCtx(llm), {
      name: 'a',
    });
    expect(llm.lastCall()?.opts.temperature).toBe(0);
  });

  it('combines ctx.cancelSignal with the call timeout (caller cancel still aborts)', async () => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [
        {
          id: 't',
          name: 'submit',
          input: { greeting: 'hi', selfReportedConfidence: 0.9 },
        },
      ],
    });
    const ac = new AbortController();
    await new SkillRunner().run(helloSkill(), makeCtx(llm, { cancelSignal: ac.signal }), {
      name: 'x',
    });
    const passed = llm.lastCall()?.opts.signal;
    expect(passed).toBeInstanceOf(AbortSignal);
    // The combined signal must abort when the caller's cancel fires.
    expect(passed!.aborted).toBe(false);
    ac.abort();
    expect(passed!.aborted).toBe(true);
  });

  it('always passes a timeout signal even when ctx.cancelSignal is undefined', async () => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [
        {
          id: 't',
          name: 'submit',
          input: { greeting: 'hi', selfReportedConfidence: 0.9 },
        },
      ],
    });
    await new SkillRunner().run(helloSkill(), makeCtx(llm), { name: 'x' });
    expect(llm.lastCall()?.opts.signal).toBeInstanceOf(AbortSignal);
  });

  it('passes the bare cancel signal when both time limits are disabled', async () => {
    const prev = process.env['QAIRA_LLM_TIMEOUT_MS'];
    const prevMax = process.env['QAIRA_LLM_MAX_CALL_MS'];
    process.env['QAIRA_LLM_TIMEOUT_MS'] = '0';
    process.env['QAIRA_LLM_MAX_CALL_MS'] = '0';
    try {
      const llm = new MockLlmClient();
      llm.enqueue({
        toolCalls: [
          { id: 't', name: 'submit', input: { greeting: 'hi', selfReportedConfidence: 0.9 } },
        ],
      });
      const ac = new AbortController();
      await new SkillRunner().run(helloSkill(), makeCtx(llm, { cancelSignal: ac.signal }), {
        name: 'x',
      });
      // Timeout disabled → the caller's signal is passed through unchanged.
      expect(llm.lastCall()?.opts.signal).toBe(ac.signal);
    } finally {
      if (prev === undefined) delete process.env['QAIRA_LLM_TIMEOUT_MS'];
      else process.env['QAIRA_LLM_TIMEOUT_MS'] = prev;
      if (prevMax === undefined) delete process.env['QAIRA_LLM_MAX_CALL_MS'];
      else process.env['QAIRA_LLM_MAX_CALL_MS'] = prevMax;
    }
  });

  it('produces a non-trivial JSON Schema for the submit tool from a v3-shape Zod schema', async () => {
    // A schema imported from @qaira/shared — confirms the v3-shape path
    // through zod-to-json-schema works end-to-end.
    const RealSkill: Skill<{ x: string }, { y: number }> = {
      id: 'real',
      phase: 'DESIGN',
      description: 'real-shape test',
      modelTier: 2,
      inputSchema: z.object({ x: z.string() }),
      outputSchema: z.object({ y: z.number() }),
      allowedTools: [],
      systemPrompt: () => 'sys',
      userPrompt: () => 'user',
      confidenceFn: () => 0.9,
    };

    const llm = new MockLlmClient();
    llm.enqueue({ toolCalls: [{ id: 't', name: 'submit', input: { y: 7 } }] });

    await new SkillRunner().run(RealSkill, makeCtx(llm), { x: 'a' });
    const tool = llm.lastCall()?.opts.tools?.[0];
    expect(tool?.input_schema).toBeTruthy();
    // The exact shape varies by converter; we just want SOMETHING beyond
    // an empty `{ "$schema": ... }` placeholder.
    expect(Object.keys(tool!.input_schema).length).toBeGreaterThan(1);
  });
});

describe('SkillRunner — SkillError surface', () => {
  it('SkillError carries skillId, workflowId, and code', async () => {
    const llm = new MockLlmClient();
    try {
      await new SkillRunner().run(helloSkill(), makeCtx(llm), { name: 99 });
      expect.fail('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(SkillError);
      const se = err as SkillError;
      expect(se.code).toBe('qaira.skill.invalid_input');
      expect(se.skillId).toBe('hello.world');
      expect(se.workflowId).toBe(workflowId);
      expect(se.cause).toBeDefined();
    }
  });
});

// ── Project memory slicing (W2-T5) ───────────────────────────────────

import { parseProjectMemory } from '../../../src/memory/parse.js';

const FULL_MEMORY_TEXT = `# Qaira Project Memory

## Project Overview
Sample app description.

## Test Conventions
- Locator preference: data-testid > role > text

## Risk Hotspots
- Auth flow

## Domain Oracles
- Successful login redirects to /dashboard

## Known Flakiness
- /reports flakes on first load
`;

describe('SkillRunner — project memory slicing (W2-T5)', () => {
  it('uses ctx.projectMemory verbatim when qairaMemoryFull is NOT supplied', async () => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [
        { id: 't', name: 'submit', input: { greeting: 'hi', selfReportedConfidence: 0.9 } },
      ],
    });
    const skill = helloSkill({
      systemPrompt: (ctx) => `MEMORY:[${ctx.projectMemory}]`,
    });
    await new SkillRunner().run(
      skill,
      makeCtx(llm, { projectMemory: 'caller-supplied verbatim' }),
      { name: 'a' },
    );
    expect(llm.lastCall()?.opts.systemPrompt).toContain('caller-supplied verbatim');
  });

  it('overrides ctx.projectMemory with the per-skill slice when qairaMemoryFull is set', async () => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [
        { id: 't', name: 'submit', input: { greeting: 'hi', selfReportedConfidence: 0.9 } },
      ],
    });

    // hello.world isn't in MEMORY_SECTIONS_PER_SKILL → falls back to 'all'.
    const fullMem = parseProjectMemory(FULL_MEMORY_TEXT);
    const skill = helloSkill({
      systemPrompt: (ctx) => `MEMORY:[${ctx.projectMemory}]`,
    });
    await new SkillRunner().run(
      skill,
      makeCtx(llm, { projectMemory: 'should-be-overridden', qairaMemoryFull: fullMem }),
      { name: 'a' },
    );
    const sys = llm.lastCall()!.opts.systemPrompt;
    // Slice is 'all' → contains every section, NOT the original placeholder.
    expect(sys).not.toContain('should-be-overridden');
    expect(sys).toContain('Test Conventions');
    expect(sys).toContain('Domain Oracles');
    expect(sys).toContain('Known Flakiness');
  });

  it('write-style skill (in the per-skill table) only sees Conventions + Known Flakiness', async () => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [
        { id: 't', name: 'submit', input: { greeting: 'hi', selfReportedConfidence: 0.9 } },
      ],
    });

    const fullMem = parseProjectMemory(FULL_MEMORY_TEXT);
    // Reuse hello.world's shape but identify as 'write.web' so the
    // per-skill table picks the constrained slice.
    const skill = helloSkill({
      id: 'write.web',
      phase: 'WRITING',
      systemPrompt: (ctx) => `MEMORY:[${ctx.projectMemory}]`,
    });
    await new SkillRunner().run(skill, makeCtx(llm, { qairaMemoryFull: fullMem }), {
      name: 'a',
    });

    const sys = llm.lastCall()!.opts.systemPrompt;
    expect(sys).toContain('Test Conventions');
    expect(sys).toContain('Known Flakiness');
    // Excluded sections per the per-skill rules.
    expect(sys).not.toContain('Project Overview');
    expect(sys).not.toContain('Risk Hotspots');
    expect(sys).not.toContain('Domain Oracles');
  });

  it('does NOT mutate the caller-supplied ctx', async () => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [
        { id: 't', name: 'submit', input: { greeting: 'hi', selfReportedConfidence: 0.9 } },
      ],
    });
    const fullMem = parseProjectMemory(FULL_MEMORY_TEXT);
    const ctx = makeCtx(llm, {
      projectMemory: 'untouched',
      qairaMemoryFull: fullMem,
    });
    await new SkillRunner().run(helloSkill(), ctx, { name: 'a' });
    // Original ctx still has its placeholder text — runner built a
    // fresh effectiveCtx instead of mutating in place.
    expect(ctx.projectMemory).toBe('untouched');
  });
});

// Live test H1: write.web streamed for 220–505 s and the old 240 s
// whole-call limit aborted it ("Request was aborted.", exit 5). The limit is
// now an idle timeout that resets on every streamed chunk, plus a long cap.
describe('SkillRunner — call timeouts', () => {
  const ENV = ['QAIRA_LLM_TIMEOUT_MS', 'QAIRA_LLM_MAX_CALL_MS'] as const;
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const k of ENV) saved[k] = process.env[k];
  });
  afterEach(() => {
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  const ok = {
    output: '',
    toolCalls: [
      { id: 't', name: 'submit', input: { greeting: 'hi', selfReportedConfidence: 0.9 } },
    ],
    usage: { inputTokens: 1, outputTokens: 1 },
    model: 'm',
    latencyMs: 1,
    costUsdCents: 0,
    stopReason: 'tool_use',
  };

  /** Streams for `totalMs`, reporting activity every `everyMs` (never, when 0). */
  function streamingLlm(totalMs: number, everyMs: number): LlmClientLike {
    return {
      call: (opts) =>
        new Promise((resolve, reject) => {
          const tick = everyMs > 0 ? setInterval(() => opts.onActivity?.(), everyMs) : undefined;
          const done = setTimeout(() => {
            clearInterval(tick);
            resolve(ok);
          }, totalMs);
          opts.signal?.addEventListener('abort', () => {
            clearInterval(tick);
            clearTimeout(done);
            reject(Object.assign(new Error('Request was aborted.'), { name: 'AbortError' }));
          });
        }),
    };
  }

  it('lets a call that keeps streaming run past the idle timeout', async () => {
    process.env['QAIRA_LLM_TIMEOUT_MS'] = '80';
    const result = await new SkillRunner().run(helloSkill(), makeCtx(streamingLlm(300, 20)), {
      name: 'x',
    });
    expect(result.output.greeting).toBe('hi');
  });

  it('aborts a call that goes quiet, with a plain timeout error naming the setting', async () => {
    process.env['QAIRA_LLM_TIMEOUT_MS'] = '50';
    const err = await new SkillRunner()
      .run(helloSkill(), makeCtx(streamingLlm(5_000, 0)), { name: 'x' })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'qaira.llm.timeout' });
    expect((err as Error).message).toMatch(/hello\.world/);
    expect((err as Error).message).toMatch(/QAIRA_LLM_TIMEOUT_MS/);
    expect((err as Error).message).not.toMatch(/Request was aborted/);
    const failed = storage.db
      .prepare("SELECT payload_json FROM audit_log WHERE event = 'model.failed'")
      .get() as { payload_json: string };
    expect(JSON.parse(failed.payload_json)).toMatchObject({ errorCode: 'qaira.llm.timeout' });
  });

  it('aborts a call that streams past the overall cap', async () => {
    process.env['QAIRA_LLM_TIMEOUT_MS'] = '1000';
    process.env['QAIRA_LLM_MAX_CALL_MS'] = '100';
    const err = await new SkillRunner()
      .run(helloSkill(), makeCtx(streamingLlm(5_000, 10)), { name: 'x' })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'qaira.llm.timeout' });
    expect((err as Error).message).toMatch(/QAIRA_LLM_MAX_CALL_MS/);
  });

  it('a caller cancel is not reported as a timeout', async () => {
    const ac = new AbortController();
    const run = new SkillRunner()
      .run(helloSkill(), makeCtx(streamingLlm(5_000, 0), { cancelSignal: ac.signal }), {
        name: 'x',
      })
      .catch((e: unknown) => e);
    setTimeout(() => ac.abort(), 20);
    const err = await run;
    expect(err).not.toMatchObject({ code: 'qaira.llm.timeout' });
  });
});

describe('SkillRunner — normalizeOutput', () => {
  it('applies the skill’s normalizeOutput before confidence and records it', async () => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [
        { id: 't', name: 'submit', input: { greeting: 'hi', selfReportedConfidence: 0.4 } },
      ],
    });
    const result = await new SkillRunner().run(
      helloSkill({
        normalizeOutput: (o, input) => ({ ...o, greeting: `${o.greeting}, ${input.name}` }),
      }),
      makeCtx(llm),
      { name: 'x' },
    );
    expect(result.output.greeting).toBe('hi, x');
    expect(result.confidence).toBe(0.4);
    const completed = storage.db
      .prepare("SELECT payload_json FROM audit_log WHERE event = 'skill.completed'")
      .get() as { payload_json: string };
    expect(JSON.parse(completed.payload_json)).toMatchObject({ normalized: true });
  });
});

// OpenAI live run (O19): a model reported its confidence as 1.05 (or as a
// percentage), failed validation and paid for a retry.
describe('SkillRunner — out-of-range confidence', () => {
  it.each([
    [1.05, 1],
    [90, 0.9],
  ])('accepts %s as %s without a retry', async (reported, expected) => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [
        { id: 't', name: 'submit', input: { greeting: 'hi', selfReportedConfidence: reported } },
      ],
    });
    const result = await new SkillRunner().run(helloSkill(), makeCtx(llm), { name: 'x' });
    expect(result.output.selfReportedConfidence).toBe(expected);
    expect(result.modelMeta.retries).toBe(0);
  });

  it('still rejects a value that is not a confidence', async () => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [
        { id: 't', name: 'submit', input: { greeting: 'hi', selfReportedConfidence: 250 } },
      ],
    });
    llm.enqueue({
      toolCalls: [
        { id: 't2', name: 'submit', input: { greeting: 'hi', selfReportedConfidence: 0.5 } },
      ],
    });
    const result = await new SkillRunner().run(helloSkill(), makeCtx(llm), { name: 'x' });
    expect(result.modelMeta.retries).toBe(1);
  });
});
