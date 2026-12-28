import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid, type RiskScoreOutput } from '@qaira/shared';
import { AuditLogger, SkillRunner, Storage } from '@qaira/runtime';
import { MockLlmClient } from '@qaira/runtime/test-helpers';
import { riskScoreSkill, type RiskScoreInput } from '../../../src/requirements/risk-score.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const goldensRoot = path.resolve(__dirname, '../../goldens/risk.score');

interface GoldenCase {
  name: string;
  input: RiskScoreInput;
  expected: RiskScoreOutput;
}

const cases: GoldenCase[] = readdirSync(path.join(goldensRoot, 'inputs'))
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((filename) => {
    const name = filename.replace(/\.json$/, '');
    const input = JSON.parse(
      readFileSync(path.join(goldensRoot, 'inputs', filename), 'utf-8'),
    ) as RiskScoreInput;
    const expected = JSON.parse(
      readFileSync(path.join(goldensRoot, 'expected', filename), 'utf-8'),
    ) as RiskScoreOutput;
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

describe('risk.score — golden fixtures', () => {
  it('discovers at least 3 cases (BuildPlan W3-T2 minimum)', () => {
    expect(cases.length).toBeGreaterThanOrEqual(3);
  });

  it.each(cases)('$name: mocked LLM round-trip produces the expected shape', async (testCase) => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [{ id: `t_${testCase.name}`, name: 'submit', input: testCase.expected }],
    });

    const result = await new SkillRunner().run(
      riskScoreSkill,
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

    // Per-requirement coverage must be 1:1 in our goldens.
    const expectedIds = new Set(testCase.input.requirements.map((r) => r.id));
    const actualIds = new Set(result.output.perRequirement.map((r) => r.requirementId));
    for (const id of expectedIds) {
      expect(actualIds.has(id), `golden ${testCase.name}: missing risk for ${id}`).toBe(true);
    }
  });

  it.each(cases)('$name: emits the expected audit event sequence', async (testCase) => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [{ id: `t_${testCase.name}`, name: 'submit', input: testCase.expected }],
    });

    await new SkillRunner().run(
      riskScoreSkill,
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
        .prepare("SELECT event FROM audit_log WHERE skill_id = 'risk.score' ORDER BY id")
        .all() as Array<{ event: string }>
    ).map((r) => r.event);

    expect(events).toEqual(['skill.invoked', 'model.called', 'skill.completed']);
  });

  it('low-readonly case (001) yields LOW overall risk', () => {
    const c = cases.find((c) => c.name === '001-low-readonly');
    expect(c).toBeDefined();
    expect(c!.expected.overallLevel).toBe('LOW');
  });

  it('auth-mixed case (002) yields HIGH overall risk per the auth=min-HIGH rule', () => {
    const c = cases.find((c) => c.name === '002-auth-mixed');
    expect(c).toBeDefined();
    expect(c!.expected.overallLevel).toBe('HIGH');
    // R1 (account creation) must be HIGH, R2 (password policy) MEDIUM.
    const r1 = c!.expected.perRequirement.find((r) => r.requirementId === 'R1');
    const r2 = c!.expected.perRequirement.find((r) => r.requirementId === 'R2');
    expect(r1?.level).toBe('HIGH');
    expect(r2?.level).toBe('MEDIUM');
  });

  it('payment-critical case (003) yields CRITICAL overall risk', () => {
    const c = cases.find((c) => c.name === '003-payment-critical');
    expect(c).toBeDefined();
    expect(c!.expected.overallLevel).toBe('CRITICAL');
    const r1 = c!.expected.perRequirement.find((r) => r.requirementId === 'R1');
    expect(r1?.level).toBe('CRITICAL');
    expect(r1?.factors).toContain('financial_transaction');
  });

  it('every per-requirement risk has at least one factor (factorCoverage = 1)', () => {
    for (const c of cases) {
      for (const r of c.expected.perRequirement) {
        expect(
          r.factors.length,
          `golden ${c.name}: requirement ${r.requirementId} has no factors`,
        ).toBeGreaterThan(0);
      }
    }
  });
});
