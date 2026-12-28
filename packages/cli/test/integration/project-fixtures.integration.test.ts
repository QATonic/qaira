/**
 * Integration: `testing.fixtures` (v0.6). `qaira test` reads the project's
 * fixtures module from its types, tells write.web about it, and validates
 * generated specs that import it; a bad path is a usage error before any
 * model call.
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

// Playwright's `test` extended with a signed-in page, typed without `extend`
// (the shared type stub has none).
const FIXTURES = `import { test as base, expect } from '@playwright/test';
type Args = Parameters<Parameters<typeof base>[1]>[0];
export const test = base as unknown as (
  title: string,
  body: (args: Args & { loggedInPage: Args['page'] }) => unknown,
) => void;
export { expect };
`;

const SPEC = `import { test, expect } from './fixtures';
test('S1: signed-in user sees the dashboard', async ({ loggedInPage }) => {
  await loggedInPage.goto('/dashboard');
  await expect(loggedInPage.getByRole('heading')).toBeVisible();
});
`;

let tmpDir: string;
let storage: Storage;

beforeEach(async () => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-fixtures-int-'));
  installPlaywrightTypeFixture(tmpDir);
  runInit({ cwd: tmpDir, nonInteractive: true, force: true });
  mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
  writeFileSync(path.join(tmpDir, 'tests', 'fixtures.ts'), FIXTURES);
  storage = Storage.open(path.join(tmpDir, '.qaira', 'workflows.db'), { skipMigrations: true });
});

afterEach(() => {
  storage.close();
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function setFixtures(value: string): Promise<void> {
  const set = await runConfig({
    cwd: tmpDir,
    verb: 'set',
    key: 'testing.fixtures',
    value,
    quiet: true,
  });
  expect(set.exitCode).toBe(ExitCode.SUCCESS);
}

function llm(): MockLlmClient {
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
            { path: 'tests/dashboard.spec.ts', kind: 'spec', scenarioIds: ['S1'], contents: SPEC },
          ],
          importsRequired: [],
          qairaMdSuggestions: [],
          selfReportedConfidence: 0.95,
          reasoning: 'uses the signed-in fixture',
        },
      },
    ],
  });
  return client;
}

describe('integration: project fixtures', () => {
  it('tells the writer about the fixtures and accepts specs that import them', async () => {
    await setFixtures('tests/fixtures.ts');
    const client = llm();
    const quiet = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    let result: Awaited<ReturnType<typeof runTest>>;
    try {
      result = await runTest({
        cwd: tmpDir,
        description: 'signed-in user sees the dashboard',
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
      .find((system) => system.includes('PROJECT FIXTURES'));
    expect(writer).toContain("`import { test, expect } from '../fixtures';`");
    expect(writer).toContain('- `loggedInPage`: Page');
    const workflow = new WorkflowsRepository(storage.db).findById(result.workflowId!);
    expect(workflow?.args['projectFixtures']).toMatchObject({ module: 'tests/fixtures.ts' });
    expect(readFileSync(path.join(tmpDir, 'tests', 'dashboard.spec.ts'), 'utf-8')).toContain(
      "from './fixtures'",
    );
  });

  it('stops before any model call when the fixtures module cannot be used', async () => {
    await setFixtures('tests/missing.ts');
    const client = new MockLlmClient();
    const result = await runTest({
      cwd: tmpDir,
      description: 'signed-in user sees the dashboard',
      llm: client,
      storage,
      quiet: true,
    });
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(result.error?.code).toBe('qaira.config.fixtures_invalid');
    expect(client.callCount()).toBe(0);
  });
});
