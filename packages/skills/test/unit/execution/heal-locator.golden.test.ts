import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid, type HealLocatorOutput } from '@qaira/shared';
import { AuditLogger, SkillRunner, Storage } from '@qaira/runtime';
import { MockLlmClient } from '@qaira/runtime/test-helpers';
import { healLocatorSkill, type HealLocatorInput } from '../../../src/execution/heal-locator.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const goldensRoot = path.resolve(__dirname, '../../goldens/heal.locator');

interface GoldenCase {
  name: string;
  input: HealLocatorInput;
  expected: HealLocatorOutput;
}

const cases: GoldenCase[] = readdirSync(path.join(goldensRoot, 'inputs'))
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((filename) => {
    const name = filename.replace(/\.json$/, '');
    const input = JSON.parse(
      readFileSync(path.join(goldensRoot, 'inputs', filename), 'utf-8'),
    ) as HealLocatorInput;
    const expected = JSON.parse(
      readFileSync(path.join(goldensRoot, 'expected', filename), 'utf-8'),
    ) as HealLocatorOutput;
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
       VALUES (?, 'fix', '{}', 'healing', 'LITE', 'running', ?, ?)`,
    )
    .run(workflowId, '2026-05-04T00:00:00Z', '2026-05-04T00:00:00Z');
  logger = new AuditLogger(storage.db);
});

afterEach(() => {
  storage.close();
});

describe('heal.locator — golden fixtures', () => {
  it('discovers at least 4 cases (BuildPlan W5-T1 minimum)', () => {
    expect(cases.length).toBeGreaterThanOrEqual(4);
  });

  it.each(cases)('$name: mocked LLM round-trip produces the expected shape', async (testCase) => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [{ id: `t_${testCase.name}`, name: 'submit', input: testCase.expected }],
    });

    const result = await new SkillRunner().run(
      healLocatorSkill,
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
      healLocatorSkill,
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
        .prepare("SELECT event FROM audit_log WHERE skill_id = 'heal.locator' ORDER BY id")
        .all() as Array<{ event: string }>
    ).map((r) => r.event);
    expect(events).toEqual(['skill.invoked', 'model.called', 'skill.completed']);
  });

  // ── Per-case fixKind + applyRecommendation assertions ─────────────

  it('001 selector_updated → applyRecommendation=auto_apply (testid drift, conf >= 0.85)', () => {
    const c = cases.find((c) => c.name === '001-selector-updated');
    expect(c?.expected.fix.fixKind).toBe('selector_updated');
    expect(c?.expected.applyRecommendation).toBe('auto_apply');
    expect(c?.expected.fix.confidence).toBeGreaterThanOrEqual(0.85);
  });

  it('002 alternative_strategy → applyRecommendation=human_review', () => {
    const c = cases.find((c) => c.name === '002-alternative-strategy');
    expect(c?.expected.fix.fixKind).toBe('alternative_strategy');
    expect(c?.expected.applyRecommendation).toBe('human_review');
  });

  it('003 structure_changed → applyRecommendation=human_review', () => {
    const c = cases.find((c) => c.name === '003-structure-changed');
    expect(c?.expected.fix.fixKind).toBe('structure_changed');
    expect(c?.expected.applyRecommendation).toBe('human_review');
  });

  it('004 no_fix_found → applyRecommendation=do_not_apply', () => {
    const c = cases.find((c) => c.name === '004-no-fix-found');
    expect(c?.expected.fix.fixKind).toBe('no_fix_found');
    expect(c?.expected.applyRecommendation).toBe('do_not_apply');
  });

  // ── Quality assertions across all goldens ────────────────────────

  it('every fix records candidatesConsidered or has structural justification', () => {
    for (const c of cases) {
      const candidates = c.expected.fix.candidatesConsidered.length;
      // Either the model rejected at least one alternative, OR it's a
      // no_fix_found verdict (no candidates to consider).
      const isNoFix = c.expected.fix.fixKind === 'no_fix_found';
      expect(
        candidates > 0 || isNoFix,
        `golden ${c.name}: should consider candidates or be no_fix_found`,
      ).toBe(true);
    }
  });

  it('every reasoning is non-trivial (>= 80 chars) — explains the diagnosis', () => {
    for (const c of cases) {
      expect(
        c.expected.fix.reasoning.length,
        `golden ${c.name}: reasoning too short (${c.expected.fix.reasoning.length})`,
      ).toBeGreaterThanOrEqual(80);
    }
  });

  // ── BuildPlan W5-T1 exit criterion: no_fix_found → low confidence ─

  it('no_fix_found golden produces overall confidence < 0.5', () => {
    const c = cases.find((c) => c.name === '004-no-fix-found')!;
    const computed = healLocatorSkill.confidenceFn(c.expected, {
      input: c.input,
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    });
    // 0.42 * 0.42 = 0.1764 — well under the 0.5 doc-prescribed threshold
    // for "do not auto-apply".
    expect(computed).toBeLessThan(0.5);
  });

  it('mutating any golden to no_fix_found with high confidence collapses to <= 0.5', () => {
    // Take the highest-confidence golden (selector_updated, ~0.88
    // computed) and flip the fixKind. The 0.5 sanity multiplier should
    // immediately push it under 0.5.
    const sample = cases[0]!;
    const before = healLocatorSkill.confidenceFn(sample.expected, {
      input: sample.input,
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    });
    const mutated: HealLocatorOutput = {
      ...sample.expected,
      fix: { ...sample.expected.fix, fixKind: 'no_fix_found' },
    };
    const after = healLocatorSkill.confidenceFn(mutated, {
      input: sample.input,
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    });
    expect(after).toBeLessThanOrEqual(0.5);
    expect(after).toBeLessThan(before);
  });

  // ── auto_apply gating sanity ─────────────────────────────────────

  it('only goldens with confidence > 0.85 AND a stable fixKind get auto_apply', () => {
    for (const c of cases) {
      if (c.expected.applyRecommendation === 'auto_apply') {
        expect(c.expected.fix.confidence).toBeGreaterThan(0.85);
        // The doc: auto_apply only if fixKind ∈ {selector_updated, wait_added}.
        expect(['selector_updated', 'wait_added']).toContain(c.expected.fix.fixKind);
      }
    }
  });
});
