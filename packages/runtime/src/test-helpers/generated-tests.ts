import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { WriteOutput } from '@qaira/shared';
import type { ScriptedResponse } from './mock-llm-client.js';

// A deliberately small, typed consumer dependency. Production has no substitute types.
export const PLAYWRIGHT_TYPE_FIXTURE = `
interface Locator { click(): Promise<void>; fill(value: string): Promise<void>; first(): Locator; nth(index: number): Locator; }
interface Page {
  goto(url: string): Promise<void>;
  getByRole(role: string, options?: { name?: string | RegExp }): Locator;
  getByText(text: string | RegExp): Locator;
  waitForTimeout(ms: number): Promise<void>;
}
interface Request { get(url: string): Promise<{ status(): number }>; }
interface Matchers {
  toBe(value: unknown): void;
  toHaveURL(value: string | RegExp): Promise<void>;
  toBeVisible(): Promise<void>;
  toBeTruthy(): void;
  toBeDefined(): void;
  not: Matchers;
  resolves: Matchers;
}
interface Expect {
  (value: unknown): Matchers;
  soft(value: unknown): Matchers;
  poll(callback: () => unknown): Matchers;
}
interface Test {
  (title: string, body: (args: { page: Page; request: Request }) => unknown): void;
  only: Test; skip: Test & ((condition: boolean, description?: string) => void);
  fixme: Test; fail: Test; describe: Test;
}
export declare const test: Test;
export declare const expect: Expect;
`;

/** Install tiny declaration-only Playwright fixtures; never use as production type fallbacks. */
export function installPlaywrightTypeFixture(cwd: string): void {
  const directory = path.join(cwd, 'node_modules', '@playwright', 'test');
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    path.join(directory, 'package.json'),
    JSON.stringify({ name: '@playwright/test', types: 'index.d.ts', main: 'index.js' }),
  );
  writeFileSync(path.join(directory, 'index.d.ts'), PLAYWRIGHT_TYPE_FIXTURE);
  writeFileSync(
    path.join(directory, 'index.js'),
    'throw new Error("Type fixture must never execute");',
  );
}

/** Explicit compilable LLM fixture; schema-valid random strings are not valid source code. */
export function generatedWriteResponse(testType: 'web' | 'api' = 'web'): ScriptedResponse {
  const input: WriteOutput = {
    files: [
      {
        path: testType === 'api' ? 'tests/api/generated.spec.ts' : 'tests/generated.spec.ts',
        kind: 'spec',
        scenarioIds: ['S1'],
        contents:
          "import { test, expect } from '@playwright/test';\n" +
          (testType === 'api'
            ? "test('S1: response contract', async ({ request }) => { const response = await request.get('/health'); expect(response.status()).toBe(200); });"
            : "test('S1: visible behavior', async ({ page }) => { await page.goto('/'); await expect(page.getByRole('button')).toBeVisible(); });"),
      },
    ],
    importsRequired: ['@playwright/test'],
    qairaMdSuggestions: [],
    selfReportedConfidence: 0.95,
    reasoning: 'Explicit typed fixture',
  };
  return { toolCalls: [{ id: 'generated-fixture', name: 'submit', input }] };
}
