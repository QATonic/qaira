import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid, type DesignWebOutput } from '@qaira/shared';
import { AuditLogger, SkillRunner, Storage } from '@qaira/runtime';
import { MockLlmClient } from '@qaira/runtime/test-helpers';
import { designWebSkill, type DesignWebInput } from '../../../src/design/web.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const goldensRoot = path.resolve(__dirname, '../../goldens/design.web');

interface GoldenCase {
  name: string;
  input: DesignWebInput;
  expected: DesignWebOutput;
}

const cases: GoldenCase[] = readdirSync(path.join(goldensRoot, 'inputs'))
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((filename) => {
    const name = filename.replace(/\.json$/, '');
    const input = JSON.parse(
      readFileSync(path.join(goldensRoot, 'inputs', filename), 'utf-8'),
    ) as DesignWebInput;
    const expected = JSON.parse(
      readFileSync(path.join(goldensRoot, 'expected', filename), 'utf-8'),
    ) as DesignWebOutput;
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

describe('design.web — golden fixtures', () => {
  it('discovers at least 4 cases (BuildPlan W3-T3 minimum)', () => {
    expect(cases.length).toBeGreaterThanOrEqual(4);
  });

  it.each(cases)('$name: mocked LLM round-trip produces the expected shape', async (testCase) => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [{ id: `t_${testCase.name}`, name: 'submit', input: testCase.expected }],
    });

    const result = await new SkillRunner().run(
      designWebSkill,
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

    // Per the BuildPlan exit criterion, every requirement must be covered
    // in our hand-curated goldens (otherwise we'd fail R-COV).
    const expectedReqIds = new Set(testCase.input.requirements.map((r) => r.id));
    const coveredIds = new Set(
      testCase.expected.designSpec.coverageNotes.requirementCoverage
        .filter((c) => c.scenarioIds.length > 0)
        .map((c) => c.requirementId),
    );
    for (const id of expectedReqIds) {
      expect(coveredIds.has(id), `golden ${testCase.name}: requirement ${id} is not covered`).toBe(
        true,
      );
    }
  });

  it.each(cases)('$name: emits the expected audit event sequence', async (testCase) => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [{ id: `t_${testCase.name}`, name: 'submit', input: testCase.expected }],
    });

    await new SkillRunner().run(
      designWebSkill,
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
        .prepare("SELECT event FROM audit_log WHERE skill_id = 'design.web' ORDER BY id")
        .all() as Array<{ event: string }>
    ).map((r) => r.event);

    expect(events).toEqual(['skill.invoked', 'model.called', 'skill.completed']);
  });

  it('every golden has at least one negative scenario when requirements > 1', () => {
    for (const c of cases) {
      if (c.input.requirements.length > 1) {
        const hasNegative = c.expected.designSpec.scenarios.some((s) => s.testType === 'negative');
        expect(hasNegative, `golden ${c.name}: missing a negative scenario`).toBe(true);
      }
    }
  });

  it('every golden uses at least 2 design techniques (R-DIV)', () => {
    for (const c of cases) {
      expect(
        c.expected.designSpec.coverageNotes.designTechniquesUsed.length,
        `golden ${c.name}: only ${c.expected.designSpec.coverageNotes.designTechniquesUsed.length} technique(s)`,
      ).toBeGreaterThanOrEqual(2);
    }
  });

  it('every golden has at least 3 scenarios (R-COUNT)', () => {
    for (const c of cases) {
      expect(
        c.expected.designSpec.scenarios.length,
        `golden ${c.name}: only ${c.expected.designSpec.scenarios.length} scenario(s)`,
      ).toBeGreaterThanOrEqual(3);
    }
  });

  it('every golden produces a non-trivial confidence (>= 0.7) under the doc formula', () => {
    for (const c of cases) {
      const computed = designWebSkill.confidenceFn(c.expected, {
        input: c.input,
        modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
      });
      expect(
        computed,
        `golden ${c.name}: low confidence (${computed.toFixed(3)})`,
      ).toBeGreaterThanOrEqual(0.7);
    }
  });

  it('removing a requirement coverage entry penalises confidence (R-COV)', () => {
    // BuildPlan W3-T3 exit criterion: confidence function correctly
    // penalises missing requirements coverage. Take any golden, drop one
    // coverage entry, and confirm confidence drops materially.
    const sample = cases.find((c) => c.input.requirements.length >= 2);
    expect(sample, 'expected at least one multi-requirement golden').toBeDefined();
    const before = designWebSkill.confidenceFn(sample!.expected, {
      input: sample!.input,
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    });
    const broken: DesignWebOutput = {
      ...sample!.expected,
      designSpec: {
        ...sample!.expected.designSpec,
        coverageNotes: {
          ...sample!.expected.designSpec.coverageNotes,
          // Drop the first requirement's coverage entry → uncovered.
          requirementCoverage:
            sample!.expected.designSpec.coverageNotes.requirementCoverage.slice(1),
        },
      },
    };
    const after = designWebSkill.confidenceFn(broken, {
      input: sample!.input,
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    });
    expect(after).toBeLessThan(before - 0.05);
  });
});
