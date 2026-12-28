import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ClassifyResultOutput,
  deriveClassificationSignals,
  enforceClassificationRules,
  ulid,
} from '@qaira/shared';
import { AuditLogger, SkillRunner, Storage } from '@qaira/runtime';
import { MockLlmClient } from '@qaira/runtime/test-helpers';
import {
  ClassifyResultInput,
  classifyResultSkill,
} from '../../../src/execution/classify-result.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const goldensRoot = path.resolve(__dirname, '../../goldens/classify.result');

interface GoldenCase {
  name: string;
  input: ClassifyResultInput;
  expected: ClassifyResultOutput;
}

const cases: GoldenCase[] = readdirSync(path.join(goldensRoot, 'inputs'))
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((filename) => {
    const name = filename.replace(/\.json$/, '');
    const input = JSON.parse(
      readFileSync(path.join(goldensRoot, 'inputs', filename), 'utf-8'),
    ) as ClassifyResultInput;
    const expected = JSON.parse(
      readFileSync(path.join(goldensRoot, 'expected', filename), 'utf-8'),
    ) as ClassifyResultOutput;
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
       VALUES (?, 'run', '{}', 'classifying', 'LITE', 'running', ?, ?)`,
    )
    .run(workflowId, '2026-05-04T00:00:00Z', '2026-05-04T00:00:00Z');
  logger = new AuditLogger(storage.db);
});

afterEach(() => {
  storage.close();
});

describe('classify.result — golden fixtures', () => {
  it('discovers at least 4 cases (BuildPlan W4-T2 minimum)', () => {
    expect(cases.length).toBeGreaterThanOrEqual(4);
  });

  it.each(cases)('$name: mocked LLM round-trip produces the expected shape', async (testCase) => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [{ id: `t_${testCase.name}`, name: 'submit', input: testCase.expected }],
    });

    const result = await new SkillRunner().run(
      classifyResultSkill,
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

  it.each(cases)('$name: emits the expected audit event sequence', async (testCase) => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [{ id: `t_${testCase.name}`, name: 'submit', input: testCase.expected }],
    });

    await new SkillRunner().run(
      classifyResultSkill,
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
        .prepare("SELECT event FROM audit_log WHERE skill_id = 'classify.result' ORDER BY id")
        .all() as Array<{ event: string }>
    ).map((r) => r.event);
    expect(events).toEqual(['skill.invoked', 'model.called', 'skill.completed']);
  });

  // ── Per-case category + suggestedAction assertions ─────────────────

  it('001 real_failure → suggestedAction=create_defect', () => {
    const c = cases.find((c) => c.name === '001-real-failure');
    expect(c?.expected.classification.category).toBe('real_failure');
    expect(c?.expected.classification.suggestedAction).toBe('create_defect');
  });

  it('002 flaky → suggestedAction=retry', () => {
    const c = cases.find((c) => c.name === '002-flaky');
    expect(c?.expected.classification.category).toBe('flaky');
    expect(c?.expected.classification.suggestedAction).toBe('retry');
  });

  it('003 locator_broken → suggestedAction=heal_locator', () => {
    const c = cases.find((c) => c.name === '003-locator-broken');
    expect(c?.expected.classification.category).toBe('locator_broken');
    expect(c?.expected.classification.suggestedAction).toBe('heal_locator');
  });

  it('004 environmental → suggestedAction=investigate_env', () => {
    const c = cases.find((c) => c.name === '004-environmental');
    expect(c?.expected.classification.category).toBe('environmental');
    expect(c?.expected.classification.suggestedAction).toBe('investigate_env');
  });

  it('every golden produces non-trivial confidence (>= 0.6)', () => {
    // Threshold 0.6 — flaky goldens inherently produce lower computed
    // confidence (reported * c with both ~0.83 ≈ 0.69), since a flaky
    // verdict is itself an inference from history rather than direct
    // observation. Higher-evidence cases (real_failure, locator_broken,
    // environmental) all comfortably clear 0.8.
    for (const c of cases) {
      const computed = classifyResultSkill.confidenceFn(c.expected, {
        input: c.input,
        modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
      });
      expect(computed, `golden ${c.name}: ${computed.toFixed(3)}`).toBeGreaterThanOrEqual(0.6);
    }
  });

  it('high-evidence goldens (real_failure / locator_broken / environmental) clear 0.8', () => {
    const high = cases.filter((c) =>
      ['real_failure', 'locator_broken', 'environmental'].includes(
        c.expected.classification.category,
      ),
    );
    expect(high.length).toBeGreaterThanOrEqual(3);
    for (const c of high) {
      const computed = classifyResultSkill.confidenceFn(c.expected, {
        input: c.input,
        modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
      });
      expect(computed, `golden ${c.name}: ${computed.toFixed(3)}`).toBeGreaterThanOrEqual(0.8);
    }
  });

  it('every golden cites at least 2 signals supporting the verdict', () => {
    for (const c of cases) {
      expect(
        c.expected.classification.signals.length,
        `golden ${c.name}: only ${c.expected.classification.signals.length} signal(s)`,
      ).toBeGreaterThanOrEqual(2);
    }
  });

  // ── BuildPlan W4-T2 exit criterion: "unknown" sanity check ────────

  it('mutating any golden to category=unknown with high confidence collapses to <= 0.6', () => {
    const sample = cases[0]!;
    const before = classifyResultSkill.confidenceFn(sample.expected, {
      input: sample.input,
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    });
    const mutated: ClassifyResultOutput = {
      ...sample.expected,
      classification: {
        ...sample.expected.classification,
        category: 'unknown',
        confidence: 0.92,
      },
      selfReportedConfidence: 0.92,
    };
    const after = classifyResultSkill.confidenceFn(mutated, {
      input: sample.input,
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    });
    // 0.92 * 0.92 * 0.6 ≈ 0.508 — definitely <= 0.6.
    expect(after).toBeLessThanOrEqual(0.6);
    expect(after).toBeLessThan(before);
  });
});

// Defect 18: the recorded answers already satisfy the deterministic rules.
describe('classify.result — goldens satisfy the classification rules', () => {
  for (const c of cases) {
    it(`${c.name} is unchanged by enforceClassificationRules`, () => {
      const input = ClassifyResultInput.parse(c.input);
      const expected = ClassifyResultOutput.parse(c.expected);
      const signals = deriveClassificationSignals({
        status: input.testResult.status,
        error: input.testResult.error,
        historicalRuns: input.testResult.historicalRuns,
        networkDiff: input.networkDiff,
      });
      expect(enforceClassificationRules(expected.classification, signals).applied).toEqual([]);
    });
  }
});
