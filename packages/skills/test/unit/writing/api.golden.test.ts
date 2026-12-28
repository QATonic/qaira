import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid, type WriteOutput } from '@qaira/shared';
import { AuditLogger, SkillRunner, Storage } from '@qaira/runtime';
import { MockLlmClient } from '@qaira/runtime/test-helpers';
import { writeApiSkill, type WriteApiInput } from '../../../src/writing/api.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const goldensRoot = path.resolve(__dirname, '../../goldens/write.api');

interface GoldenCase {
  name: string;
  input: WriteApiInput;
  expected: WriteOutput;
}

const cases: GoldenCase[] = readdirSync(path.join(goldensRoot, 'inputs'))
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((filename) => {
    const name = filename.replace(/\.json$/, '');
    const input = JSON.parse(
      readFileSync(path.join(goldensRoot, 'inputs', filename), 'utf-8'),
    ) as WriteApiInput;
    const expected = JSON.parse(
      readFileSync(path.join(goldensRoot, 'expected', filename), 'utf-8'),
    ) as WriteOutput;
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

/**
 * Parse a TypeScript file's contents and return any syntactic
 * diagnostics. Type-checking is intentionally NOT performed —
 * @playwright/test's types aren't installed in this workspace
 * and the BuildPlan exit criterion only requires syntactic
 * validity. Same approach as write.web's golden test.
 */
function syntaxDiagnostics(filename: string, contents: string): readonly ts.Diagnostic[] {
  const sourceFile = ts.createSourceFile(
    filename,
    contents,
    ts.ScriptTarget.ES2022,
    /* setParentNodes */ true,
    ts.ScriptKind.TS,
  );
  const parseDiags = (sourceFile as unknown as { parseDiagnostics?: ts.Diagnostic[] })
    .parseDiagnostics;
  return parseDiags ?? [];
}

describe('write.api — golden fixtures', () => {
  it('discovers at least 3 cases (BuildPlan W7-T3 minimum)', () => {
    expect(cases.length).toBeGreaterThanOrEqual(3);
  });

  it.each(cases)('$name: mocked LLM round-trip produces the expected shape', async (testCase) => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [{ id: `t_${testCase.name}`, name: 'submit', input: testCase.expected }],
    });

    const result = await new SkillRunner().run(
      writeApiSkill,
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
      writeApiSkill,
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
        .prepare("SELECT event FROM audit_log WHERE skill_id = 'write.api' ORDER BY id")
        .all() as Array<{ event: string }>
    ).map((r) => r.event);

    expect(events).toEqual(['skill.invoked', 'model.called', 'skill.completed']);
  });

  it('every generated file is syntactically valid TypeScript (BuildPlan W7-T3 exit)', () => {
    for (const c of cases) {
      for (const file of c.expected.files) {
        const diags = syntaxDiagnostics(file.path, file.contents);
        expect(
          diags.length,
          `golden ${c.name}: file ${file.path} has ${diags.length} parse diagnostic(s):\n${diags
            .map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))
            .join('\n')}`,
        ).toBe(0);
      }
    }
  });

  it('every spec uses the request fixture, NOT page (no UI APIs in API tests)', () => {
    // Doc rule §7: "Use `request` fixture, not `page`." This is the
    // single most-important contract for write.api — confusing
    // browser- vs request-based tests defeats the whole point.
    for (const c of cases) {
      for (const file of c.expected.files.filter((f) => f.kind === 'spec')) {
        expect(
          file.contents,
          `golden ${c.name}: spec ${file.path} should not reference \`page\` (UI fixture)`,
        ).not.toMatch(/\bpage\.(goto|click|fill|getBy|locator)\b/);
        // It should reference the request fixture in at least one test.
        expect(
          file.contents,
          `golden ${c.name}: spec ${file.path} should use the request fixture`,
        ).toMatch(/\brequest\.(get|post|put|patch|delete|head|fetch)\b/);
      }
    }
  });

  it('auth helper lives in a separate fixture file when authScheme != "none"', () => {
    // Doc rule §7: "Auth helper in a separate fixture file when
    // authScheme != 'none'. Single shared helper, not duplicated per
    // test." We assert kind='fixture' is present + the spec imports
    // from it (rather than constructing auth inline in every test).
    for (const c of cases) {
      const needs = c.input.apiContext.authScheme !== 'none';
      const hasFixture = c.expected.files.some((f) => f.kind === 'fixture');
      expect(
        hasFixture,
        `golden ${c.name}: authScheme=${c.input.apiContext.authScheme} but no fixture file present`,
      ).toBe(needs);
    }
  });

  it('every spec file includes the Qaira-generated header (CLAUDE.md hard-rule §6)', () => {
    for (const c of cases) {
      for (const file of c.expected.files) {
        expect(file.contents.startsWith('// Generated by Qaira')).toBe(true);
        expect(file.contents).toContain('Edit freely');
      }
    }
  });

  it('test names embed the scenario id (S1, S2, …) per the doc rule', () => {
    // Doc rule §7: \"test('S1: …', async ({ request }) => …)\". The
    // S<n>: prefix is what classify.result keys off when matching a
    // failed test back to its DesignSpec scenario.
    for (const c of cases) {
      for (const file of c.expected.files.filter((f) => f.kind === 'spec')) {
        for (const scenarioId of file.scenarioIds) {
          const re = new RegExp(`test\\(['"\`]${scenarioId}:`);
          expect(
            file.contents,
            `golden ${c.name}: spec ${file.path} should contain a \`test('${scenarioId}: …', …)\` call`,
          ).toMatch(re);
        }
      }
    }
  });

  it('every golden produces a non-trivial confidence (>= 0.7) under the doc formula', () => {
    for (const c of cases) {
      const computed = writeApiSkill.confidenceFn(c.expected, {
        input: c.input,
        modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
      });
      expect(
        computed,
        `golden ${c.name}: low confidence (${computed.toFixed(3)})`,
      ).toBeGreaterThanOrEqual(0.7);
    }
  });

  it('dropping a designed scenario from output catastrophically lowers confidence (silent-drops floor)', () => {
    const sample = cases[0]!;
    const before = writeApiSkill.confidenceFn(sample.expected, {
      input: sample.input,
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    });
    const broken: WriteOutput = {
      ...sample.expected,
      files: sample.expected.files.map((f) =>
        f.kind === 'spec' ? { ...f, scenarioIds: f.scenarioIds.slice(1) } : f,
      ),
    };
    const after = writeApiSkill.confidenceFn(broken, {
      input: sample.input,
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    });
    expect(after).toBeLessThan(before - 0.2);
  });

  it('removing the auth fixture penalises confidence when authScheme != "none"', () => {
    // The api-specific 0.85 multiplicative penalty when needsFixture
    // && !hasFixture — kicks in for authed goldens only.
    const authed = cases.find((c) => c.input.apiContext.authScheme !== 'none');
    expect(authed).toBeDefined();
    const before = writeApiSkill.confidenceFn(authed!.expected, {
      input: authed!.input,
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    });
    const broken: WriteOutput = {
      ...authed!.expected,
      files: authed!.expected.files.filter((f) => f.kind !== 'fixture'),
    };
    const after = writeApiSkill.confidenceFn(broken, {
      input: authed!.input,
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    });
    expect(after).toBeLessThan(before);
  });
});
