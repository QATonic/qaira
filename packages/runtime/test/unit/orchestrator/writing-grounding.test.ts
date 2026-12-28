/**
 * Defect 17: the writing state grounds write.web on every page the scenarios
 * reach, and reports what it captured.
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

const ORIGIN = 'http://127.0.0.1:8765';
const SITE: Record<string, string> = {
  [`${ORIGIN}/index.html`]:
    "<button data-testid='login-btn'>Log in</button>" +
    "<script>function doLogin(){ location.href='dashboard.html'; }</script>",
  [`${ORIGIN}/dashboard.html`]: '<p data-testid="greeting">Hello, demo</p>',
};

const spec = `import { test, expect } from '@playwright/test';
test('SC-03: Dashboard displays a personalised greeting', async ({ page }) => {
  await page.goto('/dashboard.html');
  await expect(page.getByTestId('greeting')).toHaveText('Hello, Demo User');
});`;

// Stub skills: write.web's prompt echoes its appContext so the test can see what it received.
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
          ? `WRITE ${JSON.stringify((input as { appContext: unknown }).appContext)}`
          : '',
      confidenceFn: () => 0.95,
    },
  ]),
);

let cwd: string;
let storage: Storage;
let audit: AuditLogger;

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'qaira-ground-'));
  installPlaywrightTypeFixture(cwd);
  storage = Storage.open(':memory:');
  audit = new AuditLogger(storage.db);
});
afterEach(() => {
  storage.close();
  rmSync(cwd, { recursive: true, force: true });
});

describe('writing state — multi-page grounding', () => {
  it('captures the dashboard as well as the start page and hands both to write.web', async () => {
    const llm = new MockLlmClient();
    for (const output of [
      { requirements: [{ id: 'R1', text: 'login' }], detectedFeatureName: 'login' },
      { score: 'LOW', factors: [] },
      {
        designSpec: {
          feature: 'login',
          scenarios: [
            { id: 'SC-03', name: 'Valid login reaches dashboard.html, which greets the user' },
          ],
        },
      },
      {
        files: [
          { kind: 'spec', path: 'tests/login.spec.ts', contents: spec, scenarioIds: ['SC-03'] },
        ],
      },
    ]) {
      llm.enqueue({ toolCalls: [{ id: ulid(), name: 'submit', input: output }] });
    }
    const captured: string[] = [];
    const orchestrator = new Orchestrator({
      storage,
      auditLogger: audit,
      llm,
      skills,
      capturePageSnapshot: async ({ url }) => {
        captured.push(url);
        const html = SITE[url];
        return html === undefined ? null : { url, html };
      },
    });
    const result = await orchestrator.startWorkflow({
      command: 'test',
      mode: 'LITE',
      args: { cwd, testDir: 'tests', description: 'login', baseUrl: `${ORIGIN}/index.html` },
    });

    expect(captured).toEqual([`${ORIGIN}/index.html`, `${ORIGIN}/dashboard.html`]);

    const writePrompt = llm
      .allCalls()
      .map((c) => c.opts.userPrompt)
      .find((p) => p.startsWith('WRITE '))!;
    const appContext = JSON.parse(writePrompt.slice('WRITE '.length)) as {
      pageSnapshot?: { url: string };
      pageSnapshots?: Array<{ url: string; html: string }>;
    };
    expect(appContext.pageSnapshots?.map((p) => p.url)).toEqual([
      `${ORIGIN}/index.html`,
      `${ORIGIN}/dashboard.html`,
    ]);
    expect(appContext.pageSnapshot?.url).toBe(`${ORIGIN}/index.html`);

    // Reported: which pages were captured; the greeting locator is grounded (no warning).
    const grounding = audit
      .listEntries({ workflowId: result.workflowId })
      .map((e) => e.payload as Record<string, unknown>)
      .filter((p) => String(p['kind']).startsWith('write.grounding'));
    expect(grounding).toContainEqual(
      expect.objectContaining({
        kind: 'write.grounding_captured',
        pages: [`${ORIGIN}/index.html`, `${ORIGIN}/dashboard.html`],
      }),
    );
    expect(grounding.some((p) => p['kind'] === 'write.grounding_warning')).toBe(false);
  });

  it('opens every page with the configured storage state, so signed-in pages are grounded', async () => {
    const llm = new MockLlmClient();
    for (const output of [
      { requirements: [{ id: 'R1', text: 'login' }], detectedFeatureName: 'login' },
      { score: 'LOW', factors: [] },
      { designSpec: { feature: 'login', scenarios: [{ id: 'SC-03', name: 'dashboard.html' }] } },
      {
        files: [
          { kind: 'spec', path: 'tests/login.spec.ts', contents: spec, scenarioIds: ['SC-03'] },
        ],
      },
    ]) {
      llm.enqueue({ toolCalls: [{ id: ulid(), name: 'submit', input: output }] });
    }
    const states: Array<string | undefined> = [];
    const orchestrator = new Orchestrator({
      storage,
      auditLogger: audit,
      llm,
      skills,
      capturePageSnapshot: async ({ url, storageState }) => {
        states.push(storageState);
        const html = SITE[url];
        return html === undefined ? null : { url, html };
      },
    });
    const statePath = path.join(cwd, 'playwright', '.auth', 'user.json');
    await orchestrator.startWorkflow({
      command: 'test',
      mode: 'LITE',
      args: {
        cwd,
        testDir: 'tests',
        description: 'login',
        baseUrl: `${ORIGIN}/index.html`,
        groundStorageState: statePath,
      },
    });

    expect(states).toEqual([statePath, statePath]);
  });
});
