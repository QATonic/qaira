import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid, type DesignApiOutput } from '@qaira/shared';
import { AuditLogger, SkillRunner, Storage } from '@qaira/runtime';
import { MockLlmClient } from '@qaira/runtime/test-helpers';
import { designApiSkill, type DesignApiInput } from '../../../src/design/api.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const goldensRoot = path.resolve(__dirname, '../../goldens/design.api');

interface GoldenCase {
  name: string;
  input: DesignApiInput;
  expected: DesignApiOutput;
}

const cases: GoldenCase[] = readdirSync(path.join(goldensRoot, 'inputs'))
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((filename) => {
    const name = filename.replace(/\.json$/, '');
    const input = JSON.parse(
      readFileSync(path.join(goldensRoot, 'inputs', filename), 'utf-8'),
    ) as DesignApiInput;
    const expected = JSON.parse(
      readFileSync(path.join(goldensRoot, 'expected', filename), 'utf-8'),
    ) as DesignApiOutput;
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

describe('design.api — golden fixtures', () => {
  it('discovers at least 3 cases (BuildPlan W7-T2 minimum)', () => {
    expect(cases.length).toBeGreaterThanOrEqual(3);
  });

  it.each(cases)('$name: mocked LLM round-trip produces the expected shape', async (testCase) => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [{ id: `t_${testCase.name}`, name: 'submit', input: testCase.expected }],
    });

    const result = await new SkillRunner().run(
      designApiSkill,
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

    // Every requirement must be covered by at least one scenario.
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
      designApiSkill,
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
        .prepare("SELECT event FROM audit_log WHERE skill_id = 'design.api' ORDER BY id")
        .all() as Array<{ event: string }>
    ).map((r) => r.event);

    expect(events).toEqual(['skill.invoked', 'model.called', 'skill.completed']);
  });

  it('every authRequired endpoint has at least one negative-auth scenario', () => {
    // BuildPlan W7-T2 exit criterion: auth scenarios always present
    // when authRequired. Walk every golden + endpoint and prove the
    // confidence function's authCoverage check would return 1.
    for (const c of cases) {
      const authNeeded = c.input.apiContext.endpoints.filter((e) => e.authRequired);
      for (const ep of authNeeded) {
        const re = new RegExp(
          `\\b${ep.method}\\b.*${ep.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
          'i',
        );
        const hasAuthNeg = c.expected.designSpec.scenarios.some((s) => {
          const stepBlob = s.steps.join('\n');
          const matchesEndpoint = re.test(stepBlob);
          const oracleMentions401 = /\b401\b|unauthor/i.test(s.oracle);
          const dataNeedsMentionsAuth = s.dataNeeds.some((d) =>
            /\b(missing|invalid|no|expired|revoked)\b.*(token|auth|key|credential)/i.test(d),
          );
          return (
            s.testType === 'negative' &&
            matchesEndpoint &&
            (oracleMentions401 || dataNeedsMentionsAuth)
          );
        });
        expect(
          hasAuthNeg,
          `golden ${c.name}: ${ep.method} ${ep.path} (authRequired) has no negative-auth scenario`,
        ).toBe(true);
      }
    }
  });

  it('every golden has at least one negative + boundary scenario', () => {
    for (const c of cases) {
      const types = new Set(c.expected.designSpec.scenarios.map((s) => s.testType));
      expect(types.has('negative'), `golden ${c.name}: no negative scenario`).toBe(true);
      expect(types.has('boundary'), `golden ${c.name}: no boundary scenario`).toBe(true);
    }
  });

  it('every scenario oracle references a status code or response.<property>', () => {
    // The api-specific R-ORACLE extension. -0.1 per offending scenario,
    // capped at -0.3. Goldens are hand-curated so this should be 0
    // offences across the board.
    const re = /\b[1-5]\d\d\b|response\./i;
    for (const c of cases) {
      const offending = c.expected.designSpec.scenarios.filter((s) => !re.test(s.oracle));
      expect(
        offending.length,
        `golden ${c.name}: ${offending.length} scenario(s) have non-API-shaped oracles: ${offending
          .map((s) => s.id)
          .join(', ')}`,
      ).toBe(0);
    }
  });

  it('every golden produces a non-trivial confidence (>= 0.7) under the doc formula', () => {
    for (const c of cases) {
      const computed = designApiSkill.confidenceFn(c.expected, {
        input: c.input,
        modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
      });
      expect(
        computed,
        `golden ${c.name}: low confidence (${computed.toFixed(3)})`,
      ).toBeGreaterThanOrEqual(0.7);
    }
  });

  it('removing an authRequired endpoint coverage penalises confidence', () => {
    // Take the auth-heavy golden (003-signup-api-key) and rewrite the
    // negative-auth scenario as happy_path. authCoverage drops →
    // confidence drops materially.
    const sample = cases.find((c) => c.name.includes('signup'));
    expect(sample).toBeDefined();
    const before = designApiSkill.confidenceFn(sample!.expected, {
      input: sample!.input,
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    });
    const broken: DesignApiOutput = {
      ...sample!.expected,
      designSpec: {
        ...sample!.expected.designSpec,
        scenarios: sample!.expected.designSpec.scenarios.map((s) =>
          // Convert any `negative` scenario to `happy_path` — so no
          // negative-auth scenarios remain.
          s.testType === 'negative' ? { ...s, testType: 'happy_path' as const } : s,
        ),
      },
    };
    const after = designApiSkill.confidenceFn(broken, {
      input: sample!.input,
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    });
    expect(after).toBeLessThan(before - 0.05);
  });
});
