import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid, type VisualDiffOutput } from '@qaira/shared';
import { AuditLogger, SkillRunner, Storage } from '@qaira/runtime';
import { MockLlmClient } from '@qaira/runtime/test-helpers';
import { visualDiffSkill, type VisualDiffInput } from '../../../src/visual/diff.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const goldensRoot = path.resolve(__dirname, '../../goldens/visual.diff');

interface GoldenCase {
  name: string;
  input: VisualDiffInput;
  expected: VisualDiffOutput;
}

const cases: GoldenCase[] = readdirSync(path.join(goldensRoot, 'inputs'))
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((filename) => {
    const name = filename.replace(/\.json$/, '');
    const input = JSON.parse(
      readFileSync(path.join(goldensRoot, 'inputs', filename), 'utf-8'),
    ) as VisualDiffInput;
    const expected = JSON.parse(
      readFileSync(path.join(goldensRoot, 'expected', filename), 'utf-8'),
    ) as VisualDiffOutput;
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
       VALUES (?, 'snapshot', '{}', 'classifying', 'LITE', 'running', ?, ?)`,
    )
    .run(workflowId, '2026-05-04T00:00:00Z', '2026-05-04T00:00:00Z');
  logger = new AuditLogger(storage.db);
});

afterEach(() => {
  storage.close();
});

describe('visual.diff — golden fixtures', () => {
  it('discovers at least 4 cases (BuildPlan W6-T4 minimum)', () => {
    expect(cases.length).toBeGreaterThanOrEqual(4);
  });

  it.each(cases)('$name: mocked LLM round-trip produces the expected shape', async (testCase) => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [{ id: `t_${testCase.name}`, name: 'submit', input: testCase.expected }],
    });
    const result = await new SkillRunner().run(
      visualDiffSkill,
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
      visualDiffSkill,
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
        .prepare("SELECT event FROM audit_log WHERE skill_id = 'visual.diff' ORDER BY id")
        .all() as Array<{ event: string }>
    ).map((r) => r.event);
    expect(events).toEqual(['skill.invoked', 'model.called', 'skill.completed']);
  });

  // ── Per-case verdict + suggestedAction mapping ─────────────────

  it('001 intentional → auto_update_baseline (conf > 0.85)', () => {
    const c = cases.find((c) => c.name === '001-intentional')!;
    expect(c.expected.classification.verdict).toBe('intentional');
    expect(c.expected.classification.suggestedAction).toBe('auto_update_baseline');
    expect(c.expected.classification.confidence).toBeGreaterThan(0.85);
  });

  it('002 regression → file_defect (conf > 0.7)', () => {
    const c = cases.find((c) => c.name === '002-regression')!;
    expect(c.expected.classification.verdict).toBe('regression');
    expect(c.expected.classification.suggestedAction).toBe('file_defect');
    expect(c.expected.classification.confidence).toBeGreaterThan(0.7);
  });

  it('003 noise → ignore_as_noise (conf > 0.8 + percentageChanged < 0.05%)', () => {
    const c = cases.find((c) => c.name === '003-noise')!;
    expect(c.expected.classification.verdict).toBe('noise');
    expect(c.expected.classification.suggestedAction).toBe('ignore_as_noise');
    expect(c.expected.classification.confidence).toBeGreaterThan(0.8);
    // Per the doc's failure-mode mitigation: "noise verdict only valid
    // when percentageChanged < 0.05%". The fixture honours this.
    expect(c.input.diffStats.percentageChanged).toBeLessThan(0.05);
  });

  it('004 ambiguous → human_review', () => {
    const c = cases.find((c) => c.name === '004-ambiguous')!;
    expect(c.expected.classification.verdict).toBe('ambiguous');
    expect(c.expected.classification.suggestedAction).toBe('human_review');
  });

  // ── Quality bars across all goldens ─────────────────────────────

  it('every reasoning is non-trivial (>= 100 chars)', () => {
    for (const c of cases) {
      expect(c.expected.classification.reasoning.length, `${c.name}`).toBeGreaterThanOrEqual(100);
    }
  });

  it('every classification cites at least one affected area', () => {
    for (const c of cases) {
      expect(c.expected.classification.affectedAreas.length, `${c.name}`).toBeGreaterThanOrEqual(1);
    }
  });

  it('high-evidence cases (intentional, regression, noise) clear computed conf >= 0.6', () => {
    const high = cases.filter((c) =>
      ['intentional', 'regression', 'noise'].includes(c.expected.classification.verdict),
    );
    expect(high.length).toBeGreaterThanOrEqual(3);
    for (const c of high) {
      const computed = visualDiffSkill.confidenceFn(c.expected);
      expect(computed, `${c.name}: ${computed.toFixed(3)}`).toBeGreaterThanOrEqual(0.6);
    }
  });

  // ── BuildPlan W6-T4 EXIT CRITERION: ambiguous sanity check ─────

  it('ambiguous golden (004) keeps confidence under 0.5 (kept low by reported * c)', () => {
    const c = cases.find((c) => c.name === '004-ambiguous')!;
    const computed = visualDiffSkill.confidenceFn(c.expected);
    // 0.55 * 0.55 = 0.3025 — well below the 0.85 auto-apply threshold
    // and below the 0.5 sanity-trigger threshold itself.
    expect(computed).toBeLessThan(0.5);
  });

  it('mutating any golden to verdict=ambiguous with high confidence collapses to <= 0.5', () => {
    const sample = cases[0]!;
    const before = visualDiffSkill.confidenceFn(sample.expected);
    const mutated: VisualDiffOutput = {
      ...sample.expected,
      classification: {
        ...sample.expected.classification,
        verdict: 'ambiguous',
        confidence: 0.92,
      },
      selfReportedConfidence: 0.92,
    };
    const after = visualDiffSkill.confidenceFn(mutated);
    // 0.92 * 0.92 * 0.5 ≈ 0.4232 — under 0.5.
    expect(after).toBeLessThanOrEqual(0.5);
    expect(after).toBeLessThan(before);
  });
});
