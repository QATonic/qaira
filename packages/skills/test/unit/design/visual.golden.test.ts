import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid, type DesignVisualOutput } from '@qaira/shared';
import { AuditLogger, SkillRunner, Storage } from '@qaira/runtime';
import { MockLlmClient } from '@qaira/runtime/test-helpers';
import { designVisualSkill, type DesignVisualInput } from '../../../src/design/visual.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const goldensRoot = path.resolve(__dirname, '../../goldens/design.visual');

interface GoldenCase {
  name: string;
  input: DesignVisualInput;
  expected: DesignVisualOutput;
}

const cases: GoldenCase[] = readdirSync(path.join(goldensRoot, 'inputs'))
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((filename) => {
    const name = filename.replace(/\.json$/, '');
    const input = JSON.parse(
      readFileSync(path.join(goldensRoot, 'inputs', filename), 'utf-8'),
    ) as DesignVisualInput;
    const expected = JSON.parse(
      readFileSync(path.join(goldensRoot, 'expected', filename), 'utf-8'),
    ) as DesignVisualOutput;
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
       VALUES (?, 'snapshot', '{}', 'design', 'LITE', 'running', ?, ?)`,
    )
    .run(workflowId, '2026-05-04T00:00:00Z', '2026-05-04T00:00:00Z');
  logger = new AuditLogger(storage.db);
});

afterEach(() => {
  storage.close();
});

describe('design.visual — golden fixtures', () => {
  it('discovers at least 3 cases (BuildPlan W6-T1 minimum)', () => {
    expect(cases.length).toBeGreaterThanOrEqual(3);
  });

  it.each(cases)('$name: mocked LLM round-trip produces the expected shape', async (testCase) => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [{ id: `t_${testCase.name}`, name: 'submit', input: testCase.expected }],
    });

    const result = await new SkillRunner().run(
      designVisualSkill,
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
      designVisualSkill,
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
        .prepare("SELECT event FROM audit_log WHERE skill_id = 'design.visual' ORDER BY id")
        .all() as Array<{ event: string }>
    ).map((r) => r.event);
    expect(events).toEqual(['skill.invoked', 'model.called', 'skill.completed']);
  });

  // ── Quality bars across all goldens ────────────────────────────

  it('every golden has at least one snapshot (R-MIN)', () => {
    for (const c of cases) {
      expect(c.expected.snapshots.length, `${c.name}`).toBeGreaterThanOrEqual(1);
    }
  });

  it('every snapshot carries a non-empty setupSteps array', () => {
    for (const c of cases) {
      for (const s of c.expected.snapshots) {
        expect(
          s.setupSteps.length,
          `${c.name} ${s.id}: empty setupSteps would fail confidenceFn setupCoverage`,
        ).toBeGreaterThan(0);
      }
    }
  });

  it('every snapshot uses one of the input viewports', () => {
    for (const c of cases) {
      const allowed = new Set(c.input.appContext.viewports.map((v) => v.name));
      for (const s of c.expected.snapshots) {
        for (const v of s.viewports) {
          expect(allowed.has(v), `${c.name} ${s.id}: viewport "${v}" not in input list`).toBe(true);
        }
      }
    }
  });

  it('every reasoning is non-trivial (>= 80 chars)', () => {
    for (const c of cases) {
      expect(c.expected.reasoning.length, `${c.name}`).toBeGreaterThanOrEqual(80);
    }
  });

  // ── BuildPlan W6-T1 EXIT CRITERION: dynamic regions excluded ───

  it('the dashboard fixture (002) excludes dynamic regions appropriately', () => {
    const c = cases.find((c) => c.name === '002-dashboard-dynamic')!;
    // The populated-dashboard snapshot must mask >= 1 dynamic region.
    const populated = c.expected.snapshots.find((s) => s.name.includes('populated'));
    expect(populated, 'expected a populated-dashboard snapshot').toBeDefined();
    expect(populated!.excludeRegions.length).toBeGreaterThanOrEqual(1);
    // Each exclusion must give a reason — the prompt asks for it
    // explicitly and the reason field is required by the schema.
    for (const ex of populated!.excludeRegions) {
      expect(ex.selector.length).toBeGreaterThan(0);
      expect(ex.reason.length).toBeGreaterThan(0);
    }
    // The dynamic-content fixture should mask the timestamp (the
    // canonical example for "non-deterministic content").
    const masksTimestamp = populated!.excludeRegions.some((ex) =>
      /timestamp|time/.test(ex.selector + ' ' + ex.reason),
    );
    expect(masksTimestamp).toBe(true);
  });

  it('non-dynamic fixtures (001, 003) have no exclusions (avoid false positives)', () => {
    const signup = cases.find((c) => c.name === '001-signup')!;
    const marketing = cases.find((c) => c.name === '003-responsive-marketing')!;
    for (const c of [signup, marketing]) {
      for (const s of c.expected.snapshots) {
        expect(
          s.excludeRegions.length,
          `${c.name} ${s.id}: static fixture should not have excludeRegions`,
        ).toBe(0);
      }
    }
  });

  // ── BuildPlan W6-T1: snapshot-explosion guard ───────────────────

  it('responsive-marketing (003) does NOT explode into N×viewports snapshots', () => {
    // 1 route × 3 viewports could naively produce 3 snapshots. Even
    // when the goldens DO produce 3 (one per viewport, because R2
    // explicitly asks about responsive behaviour), each snapshot
    // pins to a single viewport, not the cartesian product.
    const c = cases.find((c) => c.name === '003-responsive-marketing')!;
    expect(c.expected.snapshots.length).toBe(3);
    for (const s of c.expected.snapshots) {
      expect(s.viewports.length, `${s.id} should target one viewport`).toBe(1);
    }
  });

  it('every golden produces non-trivial confidence (>= 0.7)', () => {
    for (const c of cases) {
      const computed = designVisualSkill.confidenceFn(c.expected, {
        input: c.input,
        modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
      });
      expect(computed, `${c.name}: ${computed.toFixed(3)}`).toBeGreaterThanOrEqual(0.7);
    }
  });

  it('mutating any golden to drop setupSteps collapses confidence by the 0.85 setupCoverage factor', () => {
    const sample = cases[0]!;
    const before = designVisualSkill.confidenceFn(sample.expected, {
      input: sample.input,
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    });
    const broken: DesignVisualOutput = {
      ...sample.expected,
      snapshots: sample.expected.snapshots.map((s, i) => (i === 0 ? { ...s, setupSteps: [] } : s)),
    };
    const after = designVisualSkill.confidenceFn(broken, {
      input: sample.input,
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    });
    expect(after).toBeCloseTo(before * 0.85);
  });
});
