import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid, type DefectCreateOutput } from '@qaira/shared';
import { AuditLogger, SkillRunner, Storage } from '@qaira/runtime';
import { MockLlmClient } from '@qaira/runtime/test-helpers';
import {
  defectCreateSkill,
  REQUIRED_DEFECT_BODY_SECTIONS,
  type DefectCreateInput,
} from '../../../src/execution/defect-create.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const goldensRoot = path.resolve(__dirname, '../../goldens/defect.create');

interface GoldenCase {
  name: string;
  input: DefectCreateInput;
  expected: DefectCreateOutput;
}

const cases: GoldenCase[] = readdirSync(path.join(goldensRoot, 'inputs'))
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((filename) => {
    const name = filename.replace(/\.json$/, '');
    const input = JSON.parse(
      readFileSync(path.join(goldensRoot, 'inputs', filename), 'utf-8'),
    ) as DefectCreateInput;
    const expected = JSON.parse(
      readFileSync(path.join(goldensRoot, 'expected', filename), 'utf-8'),
    ) as DefectCreateOutput;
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
       VALUES (?, 'fix', '{}', 'created', 'LITE', 'running', ?, ?)`,
    )
    .run(workflowId, '2026-05-08T00:00:00Z', '2026-05-08T00:00:00Z');
  logger = new AuditLogger(storage.db);
});

afterEach(() => {
  storage.close();
});

describe('defect.create — golden fixtures', () => {
  it('discovers at least 3 cases (BuildPlan W8-T3 minimum)', () => {
    expect(cases.length).toBeGreaterThanOrEqual(3);
  });

  it.each(cases)('$name: mocked LLM round-trip produces the expected shape', async (testCase) => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [{ id: `t_${testCase.name}`, name: 'submit', input: testCase.expected }],
    });

    const result = await new SkillRunner().run(
      defectCreateSkill,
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

  it('every golden body contains every required markdown section (R-SEC)', () => {
    // The confidence function reads exactly these substrings — drift
    // here would silently lower confidence on otherwise-good defects.
    for (const c of cases) {
      for (const section of REQUIRED_DEFECT_BODY_SECTIONS) {
        expect(
          c.expected.defect.body,
          `golden ${c.name}: body missing section ${section}`,
        ).toContain(section);
      }
    }
  });

  it('every golden title starts with a bracketed severity tag matching defect.severity', () => {
    for (const c of cases) {
      const tag = `[${c.expected.defect.severity.toUpperCase()}]`;
      expect(
        c.expected.defect.title.startsWith(tag),
        `golden ${c.name}: title "${c.expected.defect.title}" should start with ${tag}`,
      ).toBe(true);
    }
  });

  it('every golden labels include the canonical "qaira" + "auto-filed" + severity tag', () => {
    for (const c of cases) {
      expect(c.expected.defect.labels).toContain('qaira');
      expect(c.expected.defect.labels).toContain('auto-filed');
      expect(c.expected.defect.labels).toContain(`severity:${c.expected.defect.severity}`);
    }
  });

  it('every golden produces a non-trivial confidence (>= 0.7) under the doc formula', () => {
    for (const c of cases) {
      const computed = defectCreateSkill.confidenceFn(c.expected, {
        input: c.input,
        modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
      });
      expect(
        computed,
        `golden ${c.name}: low confidence (${computed.toFixed(3)})`,
      ).toBeGreaterThanOrEqual(0.7);
    }
  });

  it('filed.success does NOT affect confidence (real filing happens after the skill returns)', () => {
    const sample = cases[0]!;
    const before = defectCreateSkill.confidenceFn(sample.expected, {
      input: sample.input,
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    });
    const broken: DefectCreateOutput = {
      ...sample.expected,
      filed: { ...sample.expected.filed, success: false, error: 'mcp call failed' },
    };
    const after = defectCreateSkill.confidenceFn(broken, {
      input: sample.input,
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    });
    // output.filed is the model's hallucinated guess (the actual MCP call
    // runs in fileDefect() afterward), so it must NOT move confidence.
    expect(after).toBeCloseTo(before, 6);
  });

  it('removing a required body section reduces confidence proportionally (sectionCoverage)', () => {
    const sample = cases[0]!;
    const before = defectCreateSkill.confidenceFn(sample.expected, {
      input: sample.input,
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    });
    const broken: DefectCreateOutput = {
      ...sample.expected,
      defect: {
        ...sample.expected.defect,
        // Drop the Severity section by replacing the heading.
        body: sample.expected.defect.body.replace('## Severity', '## Sev'),
      },
    };
    const after = defectCreateSkill.confidenceFn(broken, {
      input: sample.input,
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    });
    // 5/6 sections now → factor 5/6 vs 1.
    expect(after).toBeLessThan(before);
    expect(after).toBeCloseTo(before * (5 / 6), 6);
  });

  it.each(cases)('$name: emits the expected audit event sequence', async (testCase) => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [{ id: `t_${testCase.name}`, name: 'submit', input: testCase.expected }],
    });

    await new SkillRunner().run(
      defectCreateSkill,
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
        .prepare("SELECT event FROM audit_log WHERE skill_id = 'defect.create' ORDER BY id")
        .all() as Array<{ event: string }>
    ).map((r) => r.event);

    expect(events).toEqual(['skill.invoked', 'model.called', 'skill.completed']);
  });
});
