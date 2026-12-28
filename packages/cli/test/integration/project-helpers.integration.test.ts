/**
 * Integration: `testing.helpers` (v0.6). `qaira test` reads the project's helper modules
 * from their types, shows their exports to write.web, and accepts generated specs that
 * import them; a bad path is a usage error before any model call.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

const HELPER = `export function dashboardPath(team: string): string {
  return '/teams/' + team + '/dashboard';
}
`;

const SPEC = `import { test, expect } from '@playwright/test';
import { dashboardPath } from '../support/routes';
test('S1: a team member opens the team dashboard', async ({ page }) => {
  await page.goto(dashboardPath('core'));
  await expect(page.getByRole('heading')).toBeVisible();
});
`;

let tmpDir: string;
let storage: Storage;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-helpers-int-'));
  installPlaywrightTypeFixture(tmpDir);
  runInit({ cwd: tmpDir, nonInteractive: true, force: true });
  mkdirSync(path.join(tmpDir, 'tests', 'support'), { recursive: true });
  writeFileSync(path.join(tmpDir, 'tests', 'support', 'routes.ts'), HELPER);
  storage = Storage.open(path.join(tmpDir, '.qaira', 'workflows.db'), { skipMigrations: true });
});

afterEach(() => {
  storage.close();
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function setHelpers(value: string): Promise<void> {
  const set = await runConfig({
    cwd: tmpDir,
    verb: 'set',
    key: 'testing.helpers',
    value,
    quiet: true,
  });
  expect(set.exitCode).toBe(ExitCode.SUCCESS);
}

describe('integration: project helpers', () => {
  it('shows the writer the helper exports and accepts specs that import them', async () => {
    await setHelpers('["tests/support/routes.ts"]');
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
              {
                path: 'tests/team/dashboard.spec.ts',
                kind: 'spec',
                scenarioIds: ['S1'],
                contents: SPEC,
              },
            ],
            importsRequired: [],
            qairaMdSuggestions: [],
            selfReportedConfidence: 0.95,
            reasoning: 'reuses the routes helper',
          },
        },
      ],
    });
    const quiet = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    let result: Awaited<ReturnType<typeof runTest>>;
    try {
      result = await runTest({
        cwd: tmpDir,
        description: 'a team member opens the team dashboard',
        mode: 'TRUST',
        noGround: true,
        llm: client,
        storage,
      });
    } finally {
      quiet.mockRestore();
    }
    expect(result.error).toBeUndefined();
    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    const writer = client
      .allCalls()
      .map((call) => call.opts.systemPrompt)
      .find((system) => system.includes('PROJECT HELPERS'));
    expect(writer).toContain('- dashboardPath(team: string): string');
    const workflow = new WorkflowsRepository(storage.db).findById(result.workflowId!);
    expect(workflow?.args['helpers']).toEqual(['tests/support/routes.ts']);
    expect(
      readFileSync(path.join(tmpDir, 'tests', 'team', 'dashboard.spec.ts'), 'utf-8'),
    ).toContain("from '../support/routes'");
  });

  it('stops before any model call when a helper module cannot be used', async () => {
    await setHelpers('["tests/support/missing.ts"]');
    const client = new MockLlmClient();
    const result = await runTest({
      cwd: tmpDir,
      description: 'a team member opens the team dashboard',
      llm: client,
      storage,
      quiet: true,
    });
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(result.error?.code).toBe('qaira.config.helpers_invalid');
    expect(client.callCount()).toBe(0);
  });
});
