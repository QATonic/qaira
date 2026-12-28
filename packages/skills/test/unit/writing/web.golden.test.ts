import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import ts from 'typescript';
import { ulid, type WriteOutput } from '@qaira/shared';
import { AuditLogger, SkillRunner, Storage } from '@qaira/runtime';
import { MockLlmClient } from '@qaira/runtime/test-helpers';
import {
  HEADER_PLACEHOLDERS,
  injectGeneratedFileHeader,
  writeWebSkill,
  type WriteWebInput,
} from '../../../src/writing/web.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const goldensRoot = path.resolve(__dirname, '../../goldens/write.web');

interface GoldenCase {
  name: string;
  input: WriteWebInput;
  expected: WriteOutput;
}

const cases: GoldenCase[] = readdirSync(path.join(goldensRoot, 'inputs'))
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((filename) => {
    const name = filename.replace(/\.json$/, '');
    const input = JSON.parse(
      readFileSync(path.join(goldensRoot, 'inputs', filename), 'utf-8'),
    ) as WriteWebInput;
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
 * Parse a TypeScript file's contents using the TS compiler API and
 * return any syntactic diagnostics. Type-checking is intentionally not
 * performed — Playwright + Faker types aren't installed here, and the
 * BuildPlan exit criterion only requires syntactic validity. We use
 * TS's `getSyntacticDiagnostics` on a single source file rather than
 * a full program for that reason.
 */
function syntaxDiagnostics(filename: string, contents: string): readonly ts.Diagnostic[] {
  const sourceFile = ts.createSourceFile(
    filename,
    contents,
    ts.ScriptTarget.ES2022,
    /* setParentNodes */ true,
    ts.ScriptKind.TS,
  );
  // The "syntactic diagnostics" path through createSourceFile produces
  // parse errors only — not type errors. Pull them off the SourceFile
  // node directly. The field is internal to ts but stable across 5.x.
  const parseDiags = (sourceFile as unknown as { parseDiagnostics?: ts.Diagnostic[] })
    .parseDiagnostics;
  return parseDiags ?? [];
}

describe('write.web — golden fixtures', () => {
  it('discovers at least 3 cases (BuildPlan W3-T4 minimum)', () => {
    expect(cases.length).toBeGreaterThanOrEqual(3);
  });

  it.each(cases)('$name: mocked LLM round-trip produces the expected shape', async (testCase) => {
    const llm = new MockLlmClient();
    llm.enqueue({
      toolCalls: [{ id: `t_${testCase.name}`, name: 'submit', input: testCase.expected }],
    });

    const result = await new SkillRunner().run(
      writeWebSkill,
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
      writeWebSkill,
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
        .prepare("SELECT event FROM audit_log WHERE skill_id = 'write.web' ORDER BY id")
        .all() as Array<{ event: string }>
    ).map((r) => r.event);

    expect(events).toEqual(['skill.invoked', 'model.called', 'skill.completed']);
  });

  // ── Exit criterion #1: every designed scenario is implemented ────────

  it.each(cases)(
    '$name: every DesignSpec scenario id appears in some file.scenarioIds',
    (testCase) => {
      const designedIds = testCase.input.designSpec.scenarios.map((s) => s.id);
      const referencedIds = new Set(testCase.expected.files.flatMap((f) => f.scenarioIds));
      for (const id of designedIds) {
        expect(
          referencedIds.has(id),
          `golden ${testCase.name}: scenario ${id} not implemented`,
        ).toBe(true);
      }
    },
  );

  it.each(cases)(
    '$name: every DesignSpec scenario id appears literally in generated code',
    (testCase) => {
      const designedIds = testCase.input.designSpec.scenarios.map((s) => s.id);
      for (const id of designedIds) {
        const found = testCase.expected.files.some((f) => f.contents.includes(`${id}:`));
        expect(found, `golden ${testCase.name}: scenario "${id}:" not present in any file`).toBe(
          true,
        );
      }
    },
  );

  // ── Exit criterion #2: generated code is syntactically valid TS ──────

  it.each(cases)(
    '$name: every generated file parses as TypeScript (no syntax errors)',
    (testCase) => {
      for (const file of testCase.expected.files) {
        const diags = syntaxDiagnostics(file.path, file.contents);
        const messages = diags.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
        expect(diags.length, `golden ${testCase.name} ${file.path}: ${messages.join('; ')}`).toBe(
          0,
        );
      }
    },
  );

  it.each(cases)('$name: parses cleanly AFTER header injection too', (testCase) => {
    for (const file of testCase.expected.files) {
      const injected = injectGeneratedFileHeader(
        file.contents,
        '01HZZZZZZZZZZZZZZZZZZZZZZZ',
        '2026-05-06T12:00:00Z',
        '0.5.2',
      );
      const diags = syntaxDiagnostics(file.path, injected);
      const messages = diags.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
      expect(
        diags.length,
        `golden ${testCase.name} ${file.path} (post-injection): ${messages.join('; ')}`,
      ).toBe(0);
    }
  });

  // ── Other quality assertions on the goldens ──────────────────────────

  it.each(cases)('$name: every file embeds the Qaira-generated header placeholders', (testCase) => {
    for (const file of testCase.expected.files) {
      expect(file.contents, `${testCase.name} ${file.path}: missing header`).toContain(
        '// Generated by Qaira',
      );
      expect(file.contents).toContain(HEADER_PLACEHOLDERS.workflowId);
      expect(file.contents).toContain(HEADER_PLACEHOLDERS.generatedAt);
    }
  });

  it.each(cases)('$name: every spec imports @playwright/test', (testCase) => {
    const specFiles = testCase.expected.files.filter((f) => f.kind === 'spec');
    expect(specFiles.length).toBeGreaterThan(0);
    for (const f of specFiles) {
      expect(f.contents).toMatch(/@playwright\/test/);
    }
  });

  it.each(cases)('$name: paths land under the testDir prefix', (testCase) => {
    for (const file of testCase.expected.files) {
      expect(
        file.path.startsWith(`${testCase.input.testDir}/`),
        `${testCase.name}: ${file.path} not under ${testCase.input.testDir}/`,
      ).toBe(true);
    }
  });

  it.each(cases)('$name: every golden produces confidence >= 0.8 (no silent drops)', (testCase) => {
    const computed = writeWebSkill.confidenceFn(testCase.expected, {
      input: testCase.input,
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    });
    expect(
      computed,
      `golden ${testCase.name}: confidence ${computed.toFixed(3)}`,
    ).toBeGreaterThanOrEqual(0.8);
  });

  it('dropping a scenario from any golden hits the 0.6 silent-drop floor', () => {
    // BuildPlan W3-T4 exit criterion confirmation: confidence collapses
    // when scenarios are silently dropped.
    const sample = cases.find((c) => c.input.designSpec.scenarios.length >= 2);
    expect(sample, 'expected at least one multi-scenario golden').toBeDefined();
    const dropped: WriteOutput = {
      ...sample!.expected,
      files: sample!.expected.files.map((f) => ({
        ...f,
        // Drop every scenarioId after the first.
        scenarioIds: f.scenarioIds.slice(0, 1),
      })),
    };
    const computed = writeWebSkill.confidenceFn(dropped, {
      input: sample!.input,
      modelMeta: { retries: 0, latencyMs: 0, usage: { inputTokens: 0, outputTokens: 0 } },
    });
    // 0.6 * reported (somewhere in 0.85..0.88) ≈ 0.51..0.53
    expect(computed).toBeLessThan(0.6);
  });
});

// Defect 3: an unsafe file path in the model's output fails schema validation, so the
// runner retries with the error instead of the path reaching the publisher.
describe('write.web — unsafe output paths trigger a retry', () => {
  it('retries when the model returns a path that escapes the project', async () => {
    const good = cases[0]!;
    const bad: WriteOutput = {
      ...good.expected,
      files: good.expected.files.map((f, i) => (i === 0 ? { ...f, path: '../../x.ts' } : f)),
    };
    const llm = new MockLlmClient();
    llm.enqueue(
      { toolCalls: [{ id: 't_bad', name: 'submit', input: bad }] },
      { toolCalls: [{ id: 't_good', name: 'submit', input: good.expected }] },
    );
    const result = await new SkillRunner().run(
      writeWebSkill,
      { workflowId, projectMemory: '', prior: {}, auditLogger: logger, llm },
      good.input,
    );
    expect(llm.callCount()).toBe(2);
    expect(result.output.files[0]!.path).toBe(good.expected.files[0]!.path);
    expect(llm.lastUserPrompt()).toMatch(/relative path/i);
  });
});
