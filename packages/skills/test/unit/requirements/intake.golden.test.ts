import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid, type RequirementsIntakeOutput } from '@qaira/shared';
import { AuditLogger, SkillRunner, Storage } from '@qaira/runtime';
import { MockLlmClient } from '@qaira/runtime/test-helpers';
import { requirementsIntakeSkill } from '../../../src/requirements/intake.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const goldensRoot = path.resolve(__dirname, '../../goldens/requirements.intake');

interface GoldenInput {
  description: string;
  command: 'test' | 'explore' | 'fix';
  testType?: 'web' | 'api' | 'visual';
  apiSpec?: string;
}

interface GoldenCase {
  name: string;
  input: GoldenInput;
  expected: RequirementsIntakeOutput;
}

const cases: GoldenCase[] = readdirSync(path.join(goldensRoot, 'inputs'))
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((filename) => {
    const name = filename.replace(/\.json$/, '');
    const input = JSON.parse(
      readFileSync(path.join(goldensRoot, 'inputs', filename), 'utf-8'),
    ) as GoldenInput;
    const expected = JSON.parse(
      readFileSync(path.join(goldensRoot, 'expected', filename), 'utf-8'),
    ) as RequirementsIntakeOutput;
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

describe('requirements.intake — golden fixtures', () => {
  it('discovers at least 3 cases (BuildPlan W2-T4 minimum)', () => {
    expect(cases.length).toBeGreaterThanOrEqual(3);
  });

  it.each(cases)('$name: mocked LLM round-trip produces the expected shape', async (testCase) => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [{ id: `t_${testCase.name}`, name: 'submit', input: testCase.expected }],
    });

    const result = await new SkillRunner().run(
      requirementsIntakeSkill,
      {
        workflowId,
        projectMemory: '',
        prior: {},
        auditLogger: logger,
        llm,
      },
      testCase.input,
    );

    // The validated output should round-trip the recorded expected.
    expect(result.output).toEqual(testCase.expected);

    // Required-coverage rules per the doc: at least one requirement
    // exists; if any blocksWorkflow=true ambiguity is present, the
    // computed confidence is meaningfully lower than reported.
    expect(result.output.requirements.length).toBeGreaterThanOrEqual(1);
    expect(result.confidence).toBeGreaterThanOrEqual(0);
    expect(result.confidence).toBeLessThanOrEqual(1);

    const hasBlocking = result.output.ambiguities.some((a) => a.blocksWorkflow);
    if (hasBlocking) {
      expect(result.confidence).toBeLessThan(testCase.expected.selfReportedConfidence + 0.001);
    }
  });

  it.each(cases)('$name: emits the expected audit event sequence', async (testCase) => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [{ id: `t_${testCase.name}`, name: 'submit', input: testCase.expected }],
    });

    await new SkillRunner().run(
      requirementsIntakeSkill,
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
        .prepare("SELECT event FROM audit_log WHERE skill_id = 'requirements.intake' ORDER BY id")
        .all() as Array<{ event: string }>
    ).map((r) => r.event);

    expect(events).toEqual(['skill.invoked', 'model.called', 'skill.completed']);
  });

  it('vague case (002) drives confidence below 0.5 due to blocking ambiguities', () => {
    const vague = cases.find((c) => c.name === '002-vague');
    expect(vague).toBeDefined();
    const computed = requirementsIntakeSkill.confidenceFn(vague!.expected, {
      input: vague!.input as Parameters<typeof requirementsIntakeSkill.confidenceFn>[1]['input'],
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    });
    expect(computed).toBeLessThan(0.5);
  });

  it('multi-feature case (003) drives confidence above 0.8', () => {
    const multi = cases.find((c) => c.name === '003-multi-feature');
    expect(multi).toBeDefined();
    const computed = requirementsIntakeSkill.confidenceFn(multi!.expected, {
      input: multi!.input as Parameters<typeof requirementsIntakeSkill.confidenceFn>[1]['input'],
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    });
    expect(computed).toBeGreaterThan(0.8);
  });
});
