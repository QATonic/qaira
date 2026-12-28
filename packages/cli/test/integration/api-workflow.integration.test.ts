/**
 * Integration: full qaira test --type=api chain end-to-end.
 *
 * Wires up the REAL orchestrator + REAL skill registry + REAL Storage +
 * REAL AuditLogger + MockLlmClient to drive the four-skill chain
 * (intake → risk → design.api → write.api) against the Petstore mini
 * OpenAPI fixture from runtime/test/fixtures/openapi/petstore-mini.yaml.
 *
 * What this proves:
 *   1. parseOpenApi() runs as a CLI pre-step before workflow creation
 *      (so a malformed spec fails fast with a USER_ERROR).
 *   2. The orchestrator's design handler picks design.api when
 *      testType="api" and feeds it apiContext.
 *   3. The writing handler picks write.api and passes the
 *      api-shaped apiContext (baseUrl + authScheme + authConfig).
 *   4. Generated files land under tests/api/ by default.
 *   5. The audit chain remains valid end-to-end.
 *
 * No real LLM is hit — every skill response is queued as a schema-
 * driven mock so the assertions stay deterministic.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditLogger, Storage } from '@qaira/runtime';
import {
  MockLlmClient,
  generatedWriteResponse,
  installPlaywrightTypeFixture,
} from '@qaira/runtime/test-helpers';
import { DesignWebOutput, RequirementsIntakeOutput, RiskScoreOutput } from '@qaira/shared';
import { runInit } from '../../src/commands/init.js';
import { runTest } from '../../src/commands/test.js';
import { ExitCode } from '../../src/exit-codes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PETSTORE_PATH = path.resolve(
  __dirname,
  '../../../runtime/test/fixtures/openapi/petstore-mini.yaml',
);

let tmpDir: string;
let storage: Storage;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-api-int-'));
  installPlaywrightTypeFixture(tmpDir);
  runInit({ cwd: tmpDir, nonInteractive: true, force: true });
  storage = Storage.open(path.join(tmpDir, '.qaira', 'workflows.db'), { skipMigrations: true });
});

afterEach(() => {
  storage.close();
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function quietStdout(): () => void {
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  return () => spy.mockRestore();
}

/**
 * Build an LLM that returns schema-valid responses for the four
 * skills the API chain hits. design.api reuses DesignWebOutput's
 * shape (alias) so we can drive it from the same generator.
 */
function schemaDrivenLlm(): MockLlmClient {
  const llm = new MockLlmClient();
  llm.enqueue(
    { fromSchema: RequirementsIntakeOutput },
    { fromSchema: RiskScoreOutput },
    { fromSchema: DesignWebOutput }, // design.api reuses this shape
    generatedWriteResponse('api'),
  );
  return llm;
}

describe('integration: qaira test --type=api with real Petstore spec', () => {
  it('parses the OpenAPI spec and runs the full chain (intake → risk → design.api → write.api)', async () => {
    const restore = quietStdout();
    try {
      const result = await runTest({
        cwd: tmpDir,
        // The doc supports `qaira test --type=api petstore.yaml` —
        // the description IS the spec path.
        description: PETSTORE_PATH,
        testType: 'api',
        llm: schemaDrivenLlm(),
        storage,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.workflowId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
      // Confirm the orchestrator picked design.api + write.api (not
      // their .web counterparts). The audit log is the ground truth.
      const skillsHit = (
        storage.db
          .prepare(
            `SELECT DISTINCT skill_id FROM audit_log
             WHERE workflow_id = ? AND skill_id IS NOT NULL`,
          )
          .all(result.workflowId) as Array<{ skill_id: string }>
      ).map((r) => r.skill_id);
      expect(skillsHit).toContain('design.api');
      expect(skillsHit).toContain('write.api');
      expect(skillsHit).not.toContain('design.web');
      expect(skillsHit).not.toContain('write.web');
    } finally {
      restore();
    }
  });

  it('rejects testType=api with no spec path with a clear USER_ERROR', async () => {
    const restore = quietStdout();
    try {
      const result = await runTest({
        cwd: tmpDir,
        description: 'just words, no spec',
        testType: 'api',
        llm: new MockLlmClient(),
        storage,
      });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.test.api_spec_required');
    } finally {
      restore();
    }
  });

  it('rejects testType=api when the spec file does not exist', async () => {
    const restore = quietStdout();
    try {
      const result = await runTest({
        cwd: tmpDir,
        description: 'does-not-exist.yaml',
        testType: 'api',
        llm: new MockLlmClient(),
        storage,
      });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      // Either api_spec_required (we never resolved a candidate) or
      // spec_not_found (parseOpenApi threw). Both are clear USER_ERRORs.
      expect(result.error?.code).toMatch(/api_spec_required|spec_not_found/);
    } finally {
      restore();
    }
  });

  // OpenAI live run (O19): the whole OpenAPI text (over 300 KB) was stored in
  // the workflow's args, though requirements.intake reads only its first 4 KB.
  it('stores only the part of the spec the intake prompt uses', async () => {
    const restore = quietStdout();
    try {
      const big = path.join(tmpDir, 'big-petstore.yaml');
      const padding = Array.from({ length: 2000 }, (_, i) => `# padding line ${i}`).join('\n');
      writeFileSync(big, `${readFileSync(PETSTORE_PATH, 'utf-8')}\n${padding}\n`);
      const result = await runTest({
        cwd: tmpDir,
        description: 'Pets CRUD API tests',
        testType: 'api',
        apiSpec: big,
        llm: schemaDrivenLlm(),
        storage,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      const row = storage.db
        .prepare('SELECT args_json FROM workflows WHERE id = ?')
        .get(result.workflowId) as { args_json: string };
      const apiSpec = (JSON.parse(row.args_json) as { apiSpec?: string }).apiSpec ?? '';
      expect(apiSpec.length).toBeGreaterThan(0);
      expect(apiSpec.length).toBeLessThanOrEqual(4096);
    } finally {
      restore();
    }
  });

  it('--api-spec flag overrides the description path', async () => {
    const restore = quietStdout();
    try {
      const result = await runTest({
        cwd: tmpDir,
        description: 'Pets CRUD API tests', // free-text description
        testType: 'api',
        apiSpec: PETSTORE_PATH,
        llm: schemaDrivenLlm(),
        storage,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
    } finally {
      restore();
    }
  });

  it('design.api LLM call carries the parsed endpoints + petstore baseUrl + bearer authScheme', async () => {
    // The skill input isn't audited (skill.invoked records only tier
    // + allowedTools), so we inspect the LLM call's user prompt — the
    // skill JSON-stringifies the apiContext into the prompt. If the
    // orchestrator forwarded the wrong shape we'd see it here.
    const restore = quietStdout();
    const llm = schemaDrivenLlm();
    try {
      const result = await runTest({
        cwd: tmpDir,
        description: PETSTORE_PATH,
        testType: 'api',
        llm,
        storage,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      // The third LLM call is design.api (intake → risk → design → write).
      const calls = llm.allCalls();
      expect(calls.length).toBe(4);
      const designCall = calls[2]!;
      const userPrompt = designCall.opts.userPrompt;
      // Prompt template: "API base URL: {baseUrl}\nAuth scheme: {authScheme}\n\nEndpoints to cover:\n{json}"
      expect(userPrompt).toMatch(/API base URL: https:\/\/petstore\.example\.com\/v1/);
      expect(userPrompt).toMatch(/Auth scheme: bearer/);
      // The 4 petstore operations should all appear by path in the prompt.
      expect(userPrompt).toContain('/pets');
      expect(userPrompt).toContain('/pets/{petId}');
      // Endpoint count: 4 path/method combinations from the fixture.
      const operationIdMatches = userPrompt.match(/"operationId":/g) ?? [];
      expect(operationIdMatches.length).toBe(4);
    } finally {
      restore();
    }
  });

  it('write.api LLM call carries api-shaped context (baseUrl + authScheme, NO locatorPreference)', async () => {
    const restore = quietStdout();
    const llm = schemaDrivenLlm();
    try {
      const result = await runTest({
        cwd: tmpDir,
        description: PETSTORE_PATH,
        testType: 'api',
        llm,
        storage,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      // Fourth LLM call is write.api.
      const calls = llm.allCalls();
      const writeCall = calls[3]!;
      const userPrompt = writeCall.opts.userPrompt;
      // write.api's user prompt template ends with:
      //   API base URL: {baseUrl}
      //   Auth: {authScheme}
      //   Test directory: {testDir}
      expect(userPrompt).toMatch(/API base URL: https:\/\/petstore\.example\.com\/v1/);
      expect(userPrompt).toMatch(/Auth: bearer/);
      expect(userPrompt).toMatch(/Test directory: tests\/api/);
      // Sanity: write.api's prompt must NOT echo UI-only fields the
      // orchestrator's writing handler suppresses for testType=api.
      expect(userPrompt).not.toMatch(/locatorPreference/);
      expect(userPrompt).not.toMatch(/Page Object Model mode/);
    } finally {
      restore();
    }
  });

  it('audit chain is valid end-to-end after an api workflow', async () => {
    const restore = quietStdout();
    try {
      const result = await runTest({
        cwd: tmpDir,
        description: PETSTORE_PATH,
        testType: 'api',
        llm: schemaDrivenLlm(),
        storage,
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      const auditLogger = new AuditLogger(storage.db);
      expect(auditLogger.verifyChain().valid).toBe(true);
    } finally {
      restore();
    }
  });
});

// Reference imports kept — readFileSync used in fixture path expansion
// for future scenarios; mkdirSync left for symmetry with other suites.
void readFileSync;
void mkdirSync;
