import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid, type ExploreCharterOutput } from '@qaira/shared';
import { AuditLogger, SkillRunner, Storage } from '@qaira/runtime';
import { MockLlmClient } from '@qaira/runtime/test-helpers';
import {
  EXPLORE_HTML_MAX_CHARS,
  exploreCharterSkill,
  type ExploreCharterInput,
} from '../../../src/explore/charter.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const goldensRoot = path.resolve(__dirname, '../../goldens/explore.charter');

interface GoldenCase {
  name: string;
  input: ExploreCharterInput;
  expected: ExploreCharterOutput;
}

const cases: GoldenCase[] = readdirSync(path.join(goldensRoot, 'inputs'))
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((filename) => {
    const name = filename.replace(/\.json$/, '');
    const input = JSON.parse(
      readFileSync(path.join(goldensRoot, 'inputs', filename), 'utf-8'),
    ) as ExploreCharterInput;
    const expected = JSON.parse(
      readFileSync(path.join(goldensRoot, 'expected', filename), 'utf-8'),
    ) as ExploreCharterOutput;
    return { name, input, expected };
  });

let storage: Storage;
let logger: AuditLogger;
let workflowId: string;

beforeEach(() => {
  storage = Storage.open(':memory:');
  workflowId = ulid();
  storage.db
    .prepare(
      `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'explore', '{}', 'created', 'LITE', 'running', ?, ?)`,
    )
    .run(workflowId, '2026-05-08T00:00:00Z', '2026-05-08T00:00:00Z');
  logger = new AuditLogger(storage.db);
});

afterEach(() => {
  storage.close();
});

describe('explore.charter — golden fixtures', () => {
  it('discovers at least 2 cases (BuildPlan W8-T2 charter portion)', () => {
    expect(cases.length).toBeGreaterThanOrEqual(2);
  });

  it.each(cases)('$name: mocked LLM round-trip produces the expected shape', async (testCase) => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [{ id: `t_${testCase.name}`, name: 'submit', input: testCase.expected }],
    });

    const result = await new SkillRunner().run(
      exploreCharterSkill,
      {
        workflowId,
        projectMemory: '',
        prior: {},
        auditLogger: logger,
        llm,
      },
      testCase.input,
    );

    expect(result.output).toEqual(testCase.expected);
    expect(result.confidence).toBeGreaterThanOrEqual(0);
    expect(result.confidence).toBeLessThanOrEqual(1);
  });

  it('every golden charter has 3+ areas + 3+ oracles (R-CHAR)', () => {
    for (const c of cases) {
      expect(
        c.expected.charter.areasToProbe.length,
        `golden ${c.name}: only ${c.expected.charter.areasToProbe.length} areas`,
      ).toBeGreaterThanOrEqual(3);
      expect(
        c.expected.charter.oraclesToWatch.length,
        `golden ${c.name}: only ${c.expected.charter.oraclesToWatch.length} oracles`,
      ).toBeGreaterThanOrEqual(3);
    }
  });

  it('every finding has at least one non-empty repro step (hallucination guardrail)', () => {
    for (const c of cases) {
      for (const f of c.expected.findings) {
        expect(
          f.reproSteps.some((s) => s.trim().length > 0),
          `golden ${c.name}: finding ${f.id} has no concrete repro step`,
        ).toBe(true);
      }
    }
  });

  it('the with-snapshot golden produces at least one finding (real-bug exit criterion)', () => {
    // BuildPlan W8 done-state: "Exploratory session against the sample
    // app produces 1+ real findings with reproduction steps". The
    // signup-with-snapshot golden has console errors visible in the
    // pageSnapshot — at least one finding should call them out.
    const withSnap = cases.find((c) => c.input.pageSnapshot !== undefined);
    expect(withSnap).toBeDefined();
    expect(withSnap!.expected.findings.length).toBeGreaterThan(0);
  });

  it('the charter-only golden (no snapshot) has zero findings', () => {
    // The hallucination guardrail says findings without a concrete
    // trigger are noise. With no snapshot the LLM has nothing to
    // ground a finding in → expected output should have findings: [].
    const charterOnly = cases.find((c) => c.input.pageSnapshot === undefined);
    expect(charterOnly).toBeDefined();
    expect(charterOnly!.expected.findings.length).toBe(0);
  });

  it('every golden produces non-trivial confidence (>= 0.7)', () => {
    for (const c of cases) {
      const computed = exploreCharterSkill.confidenceFn(c.expected, {
        input: c.input,
        modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
      });
      expect(
        computed,
        `golden ${c.name}: low confidence (${computed.toFixed(3)})`,
      ).toBeGreaterThanOrEqual(0.7);
    }
  });

  it('a thin charter (areas/oracles < 3) drops confidence to 0.7× the reported value', () => {
    const sample = cases[0]!;
    const before = exploreCharterSkill.confidenceFn(sample.expected, {
      input: sample.input,
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    });
    const broken: ExploreCharterOutput = {
      ...sample.expected,
      charter: {
        ...sample.expected.charter,
        areasToProbe: sample.expected.charter.areasToProbe.slice(0, 2),
      },
    };
    const after = exploreCharterSkill.confidenceFn(broken, {
      input: sample.input,
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    });
    expect(after).toBeLessThan(before);
  });

  it('a finding with empty repro steps drops confidence (hallucination guardrail)', () => {
    const sample = cases.find((c) => c.expected.findings.length > 0);
    expect(sample).toBeDefined();
    const before = exploreCharterSkill.confidenceFn(sample!.expected, {
      input: sample!.input,
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    });
    const broken: ExploreCharterOutput = {
      ...sample!.expected,
      findings: sample!.expected.findings.map((f, i) =>
        i === 0 ? { ...f, reproSteps: ['   ', ''] } : f,
      ),
    };
    const after = exploreCharterSkill.confidenceFn(broken, {
      input: sample!.input,
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    });
    expect(after).toBeLessThan(before);
  });

  it.each(cases)('$name: emits the expected audit event sequence', async (testCase) => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [{ id: `t_${testCase.name}`, name: 'submit', input: testCase.expected }],
    });

    await new SkillRunner().run(
      exploreCharterSkill,
      {
        workflowId,
        projectMemory: '',
        prior: {},
        auditLogger: logger,
        llm,
      },
      testCase.input,
    );

    const events = (
      storage.db
        .prepare("SELECT event FROM audit_log WHERE skill_id = 'explore.charter' ORDER BY id")
        .all() as Array<{ event: string }>
    ).map((r) => r.event);

    expect(events).toEqual(['skill.invoked', 'model.called', 'skill.completed']);
  });

  it('a large pageSnapshot.html is truncated to EXPLORE_HTML_MAX_CHARS in the user prompt', async () => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [{ id: 't_huge', name: 'submit', input: cases[0]!.expected }],
    });
    const big = 'X'.repeat(EXPLORE_HTML_MAX_CHARS * 3);
    await new SkillRunner().run(
      exploreCharterSkill,
      {
        workflowId,
        projectMemory: '',
        prior: {},
        auditLogger: logger,
        llm,
      },
      {
        ...cases[0]!.input,
        pageSnapshot: { url: 'https://x', html: big, consoleErrors: [] },
      },
    );
    const prompt = llm.lastUserPrompt() ?? '';
    // Prompt contains the truncation marker and is well under 3× budget.
    expect(prompt).toContain(`truncated at ${EXPLORE_HTML_MAX_CHARS} chars`);
    expect(prompt.length).toBeLessThan(EXPLORE_HTML_MAX_CHARS * 2);
  });
});

// Defect 10: the skill runs no browser session, so it must not ask the model to
// invent elapsed time or a session timeline, and nothing may depend on one.
describe('explore.charter — no invented session timing', () => {
  it('the prompts do not ask the model for elapsed time or synthesized timestamps', async () => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [{ id: 't_prompt', name: 'submit', input: cases[0]!.expected }],
    });
    await new SkillRunner().run(
      exploreCharterSkill,
      { workflowId, projectMemory: '', prior: {}, auditLogger: logger, llm },
      cases[0]!.input,
    );
    const prompts = `${llm.lastSystemPrompt() ?? ''}\n${llm.lastUserPrompt() ?? ''}`;
    expect(prompts).not.toMatch(/durationActual/);
    expect(prompts).not.toMatch(/synthesized timestamp/i);
    expect(prompts).not.toMatch(/elapsed/i);
    expect(prompts).toMatch(/hypothes/i);
  });

  it('confidence ignores any duration the model reports', () => {
    const sample = cases[0]!;
    const meta = { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } };
    const base = exploreCharterSkill.confidenceFn(sample.expected, {
      input: sample.input,
      modelMeta: meta,
    });
    const padded = {
      ...sample.expected,
      durationActual: 3600,
    } as unknown as ExploreCharterOutput;
    expect(exploreCharterSkill.confidenceFn(padded, { input: sample.input, modelMeta: meta })).toBe(
      base,
    );
  });

  it('a note-per-area shortfall lowers confidence', () => {
    const sample = cases.find((c) => c.expected.sessionNotes.length > 0)!;
    const meta = { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } };
    const before = exploreCharterSkill.confidenceFn(sample.expected, {
      input: sample.input,
      modelMeta: meta,
    });
    const after = exploreCharterSkill.confidenceFn(
      { ...sample.expected, sessionNotes: [] },
      { input: sample.input, modelMeta: meta },
    );
    expect(after).toBeLessThan(before);
  });
});
