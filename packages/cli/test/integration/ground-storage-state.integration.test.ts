/**
 * Integration: `testing.groundStorageState`. `qaira test` checks the storage
 * state before any model call and hands only its path to grounding; the
 * file's cookies never reach a prompt or the workflow record.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage, WorkflowsRepository } from '@qaira/runtime';
import { installPlaywrightTypeFixture, MockLlmClient } from '@qaira/runtime/test-helpers';
import { DesignWebOutput, RequirementsIntakeOutput, RiskScoreOutput } from '@qaira/shared';
import { runConfig } from '../../src/commands/config.js';
import { runInit } from '../../src/commands/init.js';
import { runTest } from '../../src/commands/test.js';
import { ExitCode } from '../../src/exit-codes.js';

const SECRET = 'session-cookie-value-do-not-leak';

const SPEC = `import { test, expect } from '@playwright/test';
test('S1: the home page loads', async ({ page }) => {
  await page.goto('/');
  await expect(page.getByRole('heading')).toBeVisible();
});
`;

let tmpDir: string;
let storage: Storage;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-state-int-'));
  installPlaywrightTypeFixture(tmpDir);
  runInit({ cwd: tmpDir, nonInteractive: true, force: true });
  mkdirSync(path.join(tmpDir, 'playwright', '.auth'), { recursive: true });
  writeFileSync(
    path.join(tmpDir, 'playwright', '.auth', 'user.json'),
    JSON.stringify({ cookies: [{ name: 'sid', value: SECRET }], origins: [] }),
  );
  storage = Storage.open(path.join(tmpDir, '.qaira', 'workflows.db'), { skipMigrations: true });
});

afterEach(() => {
  storage.close();
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function setStorageState(value: string): Promise<void> {
  const set = await runConfig({
    cwd: tmpDir,
    verb: 'set',
    key: 'testing.groundStorageState',
    value,
    quiet: true,
  });
  expect(set.exitCode).toBe(ExitCode.SUCCESS);
}

describe('integration: grounding storage state', () => {
  it('stops before any model call when the storage state is missing', async () => {
    await setStorageState('playwright/.auth/admin.json');
    const client = new MockLlmClient();
    const result = await runTest({
      cwd: tmpDir,
      description: 'admin sees the dashboard',
      llm: client,
      storage,
      quiet: true,
    });
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(result.error?.code).toBe('qaira.config.ground_storage_state_invalid');
    expect(result.error?.message).toContain('playwright/.auth/admin.json');
    expect(client.callCount()).toBe(0);
  });

  it('passes the path to grounding and keeps the cookies out of prompts and the workflow', async () => {
    await setStorageState('playwright/.auth/user.json');
    const client = new MockLlmClient();
    client.enqueue({ fromSchema: RequirementsIntakeOutput });
    client.enqueue({ fromSchema: RiskScoreOutput });
    client.enqueue({ fromSchema: DesignWebOutput });
    client.enqueue({
      toolCalls: [
        {
          id: 'write',
          name: 'submit',
          input: {
            files: [
              { path: 'tests/home.spec.ts', kind: 'spec', scenarioIds: ['S1'], contents: SPEC },
            ],
            importsRequired: [],
            qairaMdSuggestions: [],
            selfReportedConfidence: 0.95,
            reasoning: 'home page',
          },
        },
      ],
    });
    const quiet = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    let result: Awaited<ReturnType<typeof runTest>>;
    try {
      result = await runTest({
        cwd: tmpDir,
        description: 'the home page loads',
        mode: 'TRUST',
        llm: client,
        storage,
      });
    } finally {
      quiet.mockRestore();
    }
    expect(result.error).toBeUndefined();
    const workflow = new WorkflowsRepository(storage.db).findById(result.workflowId!);
    expect(workflow?.args['groundStorageState']).toBe(
      path.join(tmpDir, 'playwright', '.auth', 'user.json'),
    );
    expect(JSON.stringify(workflow?.args)).not.toContain(SECRET);
    for (const call of client.allCalls()) {
      expect(call.opts.systemPrompt + call.opts.userPrompt).not.toContain(SECRET);
    }
  });
});
