/**
 * Live test H2: generated code that broke a validator rule (loop-built test
 * titles, `.catch(() => {})`, `waitForTimeout`) failed the whole workflow
 * after every model call had been paid for, with a misleading "install its
 * required Playwright types" hint. The writing state now validates the files
 * right away and gives the writer one repair attempt with the exact findings.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ulid } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import { Orchestrator } from '../../../src/orchestrator/orchestrator.js';
import type { SkillRegistry } from '../../../src/orchestrator/state-handlers/types.js';
import { Storage } from '../../../src/storage/db.js';
import { MockLlmClient } from '../../../src/test-helpers/mock-llm-client.js';
import { installPlaywrightTypeFixture } from '../../../src/test-helpers/generated-tests.js';
import {
  isMissingPlaywrightTypes,
  validationFailureMessage,
} from '../../../src/validation/messages.js';

const BAD = `import { test, expect } from '@playwright/test';
test('S1: shows the greeting', async ({ page }) => {
  await page.goto('/');
  await page.waitForTimeout(500);
  await expect(page.getByRole('button')).toBeVisible();
});`;

const GOOD = `import { test, expect } from '@playwright/test';
test('S1: shows the greeting', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('button')).toBeVisible();
});`;

// write.web's prompt echoes its `repair` input so the test can see the feedback.
const skills: SkillRegistry = Object.fromEntries(
  (
    [
      ['requirements.intake', 'REQUIREMENTS'],
      ['risk.score', 'REQUIREMENTS'],
      ['design.web', 'DESIGN'],
      ['write.web', 'WRITING'],
    ] as const
  ).map(([id, phase]) => [
    id,
    {
      id,
      phase,
      description: 'fixture',
      modelTier: 2,
      inputSchema: z.unknown(),
      outputSchema: z.record(z.string(), z.unknown()),
      allowedTools: [],
      systemPrompt: () => '',
      userPrompt: (_ctx: unknown, input: unknown) =>
        id === 'write.web'
          ? `WRITE ${JSON.stringify((input as { repair?: unknown }).repair ?? null)}`
          : '',
      confidenceFn: () => 0.95,
    },
  ]),
);

let cwd: string;
let storage: Storage;
let audit: AuditLogger;

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'qaira-repair-'));
  storage = Storage.open(':memory:');
  audit = new AuditLogger(storage.db);
});
afterEach(() => {
  storage.close();
  rmSync(cwd, { recursive: true, force: true });
});

function script(llm: MockLlmClient, writes: string[]): void {
  for (const output of [
    { requirements: [{ id: 'R1', text: 'greeting' }], detectedFeatureName: 'greeting' },
    { score: 'LOW', factors: [] },
    { designSpec: { feature: 'greeting', scenarios: [{ id: 'S1', name: 'greeting' }] } },
    ...writes.map((contents) => ({
      files: [{ kind: 'spec', path: 'tests/greeting.spec.ts', contents, scenarioIds: ['S1'] }],
    })),
  ]) {
    llm.enqueue({ toolCalls: [{ id: ulid(), name: 'submit', input: output }] });
  }
}

async function start(llm: MockLlmClient): Promise<{ workflowId: string; status: string }> {
  const orchestrator = new Orchestrator({ storage, auditLogger: audit, llm, skills });
  return orchestrator.startWorkflow({
    command: 'test',
    mode: 'LITE',
    args: { cwd, testDir: 'tests', description: 'greeting' },
  });
}

function writePrompts(llm: MockLlmClient): string[] {
  return llm
    .allCalls()
    .map((c) => c.opts.userPrompt)
    .filter((p) => p.startsWith('WRITE '));
}

describe('writing state — repair pass for validator findings', () => {
  it('repairs code the validator rejects, then continues', async () => {
    installPlaywrightTypeFixture(cwd);
    const llm = new MockLlmClient();
    script(llm, [BAD, GOOD]);
    const result = await start(llm);

    const reason = (
      storage.db
        .prepare('SELECT blocked_reason FROM workflows WHERE id = ?')
        .get(result.workflowId) as { blocked_reason: string | null }
    ).blocked_reason;
    expect(result.status, reason ?? '').toBe('succeeded');
    const prompts = writePrompts(llm);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toBe('WRITE null');
    const repair = JSON.parse(prompts[1]!.slice('WRITE '.length)) as {
      problems: string[];
      previousFiles: Array<{ path: string; contents: string }>;
    };
    expect(repair.problems.join('\n')).toMatch(/tests\/greeting\.spec\.ts:4:\d+ .*fixed delay/);
    expect(repair.previousFiles[0]).toMatchObject({
      path: 'tests/greeting.spec.ts',
      contents: BAD,
    });
    const events = audit.listEntries({ workflowId: result.workflowId });
    expect(events.map((e) => e.payload as Record<string, unknown>)).toContainEqual(
      expect.objectContaining({ kind: 'write.repair_requested' }),
    );
  });

  it('fails with the finding when the repair is still invalid, after one repair call', async () => {
    installPlaywrightTypeFixture(cwd);
    const llm = new MockLlmClient();
    script(llm, [BAD, BAD]);
    const result = await start(llm);

    expect(result.status).toBe('failed');
    expect(writePrompts(llm)).toHaveLength(2);
    const row = storage.db
      .prepare('SELECT blocked_reason FROM workflows WHERE id = ?')
      .get(result.workflowId) as { blocked_reason: string };
    expect(row.blocked_reason).toMatch(/fixed delay/);
    expect(row.blocked_reason).toMatch(/after one repair attempt/);
    expect(row.blocked_reason).not.toMatch(/Playwright types/);
  });
});

describe('validation failure messages', () => {
  const missing = {
    code: 'qaira.validation.ts2307',
    severity: 'error' as const,
    message: "Cannot find module '@playwright/test' or its corresponding type declarations.",
    file: 'tests/a.spec.ts',
    line: 1,
    column: 30,
  };

  it('recognises a missing @playwright/test install and says how to fix and resume', () => {
    expect(isMissingPlaywrightTypes(missing)).toBe(true);
    expect(isMissingPlaywrightTypes({ ...missing, message: "Cannot find module './pages'" })).toBe(
      false,
    );
    const message = validationFailureMessage(
      {
        profile: 'playwright-strict-v1',
        status: 'failed',
        compiler: { performed: true, version: '5' },
        diagnostics: [missing],
      },
      { retry: 'resume with `qaira test --workflow WF1`' },
    );
    expect(message).toMatch(/npm install -D @playwright\/test/);
    expect(message).toMatch(/qaira test --workflow WF1/);
  });

  it('names file, line and rule for code findings, without an install hint', () => {
    const message = validationFailureMessage(
      {
        profile: 'playwright-strict-v1',
        status: 'failed',
        compiler: { performed: true, version: '5' },
        diagnostics: [
          {
            code: 'qaira.validation.ignored_error',
            severity: 'error',
            message: 'Do not swallow a rejected operation in a generated test.',
            file: 'tests/a.spec.ts',
            line: 7,
            column: 5,
          },
        ],
      },
      { retry: 'x', afterRepair: true },
    );
    expect(message).toBe(
      'Generated tests failed validation after one repair attempt: tests/a.spec.ts:7:5 Do not swallow a rejected operation in a generated test. (ignored_error)',
    );
  });
});
