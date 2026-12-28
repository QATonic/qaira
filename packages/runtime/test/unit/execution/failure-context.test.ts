import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FAILURE_PAGE_MAX_CHARS,
  findPageAtFailure,
  pageAtFailure,
} from '../../../src/execution/failure-context.js';

const CONTEXT = [
  '# Instructions',
  '',
  '- Following Playwright test failed.',
  '',
  '# Error details',
  '',
  '```',
  'Error: locator.fill: Test timeout of 30000ms exceeded.',
  '```',
  '',
  '# Page snapshot',
  '',
  '```yaml',
  '- heading "404 Not Found" [level=1] [ref=e1]',
  '- paragraph [ref=e2]: Cannot GET /dashboard',
  '```',
  '',
  '# Test source',
  '',
  '```ts',
  "await page.goto('/dashboard');",
  '```',
].join('\n');

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'qaira-failctx-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// OpenAI live run (Q5/O14/O11): the classifier and the healer never saw the
// page the test was on when it failed (a 404 was filed as a real bug).
describe('pageAtFailure', () => {
  it("returns the page snapshot from Playwright's error-context attachment", () => {
    const file = path.join(dir, 'error-context.md');
    writeFileSync(file, CONTEXT);
    expect(pageAtFailure([path.join(dir, 'screenshot.png'), file])).toBe(
      '- heading "404 Not Found" [level=1] [ref=e1]\n- paragraph [ref=e2]: Cannot GET /dashboard',
    );
  });

  it('reads the yaml block of an assertion failure, which has no "Page snapshot" heading', () => {
    const file = path.join(dir, 'error-context.md');
    writeFileSync(
      file,
      [
        '# Error details',
        '',
        '```',
        'Error: expect(locator).toHaveText(expected) failed',
        '```',
        '',
        '```yaml',
        '- paragraph: Hello, demo',
        '```',
        '',
        '# Test source',
      ].join('\n'),
    );
    expect(pageAtFailure([file])).toBe('- paragraph: Hello, demo');
  });

  it('caps a long snapshot', () => {
    const file = path.join(dir, 'error-context.md');
    const long = Array.from({ length: 2000 }, (_, i) => `- text "line ${i}"`).join('\n');
    writeFileSync(file, `# Page snapshot\n\n\`\`\`yaml\n${long}\n\`\`\`\n`);
    const snapshot = pageAtFailure([file])!;
    expect(snapshot.length).toBeLessThanOrEqual(FAILURE_PAGE_MAX_CHARS + 20);
    expect(snapshot).toMatch(/… truncated$/);
  });

  it("finds a test's error-context in Playwright's test-results by its name", () => {
    const out = path.join(dir, 'test-results', 'auth-dashboard-shows-greeting');
    mkdirSync(out, { recursive: true });
    writeFileSync(
      path.join(out, 'error-context.md'),
      [
        '# Test info',
        '',
        '- Name: auth.spec.ts >> dashboard shows greeting',
        '',
        '```yaml',
        '- paragraph: Hello, demo',
        '```',
      ].join('\n'),
    );
    expect(findPageAtFailure(dir, 'auth.spec.ts > dashboard shows greeting')).toBe(
      '- paragraph: Hello, demo',
    );
    expect(findPageAtFailure(dir, 'auth.spec.ts > another test')).toBeNull();
  });

  it('returns null without an attachment or a snapshot section', () => {
    expect(pageAtFailure([])).toBeNull();
    const file = path.join(dir, 'error-context.md');
    writeFileSync(file, '# Error details\n\nboom\n');
    expect(pageAtFailure([file])).toBeNull();
    expect(pageAtFailure([path.join(dir, 'missing', 'error-context.md')])).toBeNull();
  });
});
