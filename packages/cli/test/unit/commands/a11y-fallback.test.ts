import { createHash } from 'node:crypto';
/**
 * Defect 9b: without AI triage, `qaira a11y` lists each violation with its
 * affected elements and help link, not just the rule, and --json keeps every
 * node. The fixture is real axe output for examples/qa-review-demo/site/index.html.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Storage, type AxeFinding } from '@qaira/runtime';
import { runA11y } from '../../../src/commands/a11y.js';
import { runInit } from '../../../src/commands/init.js';
import { ExitCode } from '../../../src/exit-codes.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = JSON.parse(
  readFileSync(path.resolve(here, '../../fixtures/a11y/qa-review-demo-index.axe.json'), 'utf-8'),
) as AxeFinding[];

let cwd: string;
let storage: Storage;
let savedKey: string | undefined;

beforeEach(() => {
  savedKey = process.env['ANTHROPIC_API_KEY'];
  delete process.env['ANTHROPIC_API_KEY'];
  cwd = mkdtempSync(path.join(tmpdir(), 'qaira-a11y-fallback-'));
  runInit({ cwd, nonInteractive: true, force: true });
  storage = Storage.open(path.join(cwd, '.qaira', 'workflows.db'), { skipMigrations: true });
});
afterEach(() => {
  storage.close();
  if (savedKey !== undefined) process.env['ANTHROPIC_API_KEY'] = savedKey;
  rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function scan(findings: AxeFinding[]): Promise<{
  stdout: string;
  result: Awaited<ReturnType<typeof runA11y>>;
}> {
  let stdout = '';
  const so = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    stdout += typeof chunk === 'string' ? chunk : chunk.toString();
    return true;
  });
  const se = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    const result = await runA11y({
      cwd,
      url: 'http://localhost:8765/index.html',
      storage,
      noDefects: true,
      runAxe: async () => findings,
    });
    return { stdout, result };
  } finally {
    so.mockRestore();
    se.mockRestore();
  }
}

describe('a11y without AI triage', () => {
  it('lists each violation with its elements and help link (fixture page snapshot)', async () => {
    const { stdout, result } = await scan(FIXTURE);
    expect(result.exitCode).toBe(ExitCode.TESTS_FAILED);
    expect(stdout).toContain(
      [
        '  ⚑ [violation/critical] button-name: Ensure buttons have discernible text',
        '      1 element: button[type="button"]',
        '      https://dequeuniversity.com/rules/axe/4.10/button-name?application=playwright',
        '  ⚑ [violation/serious] color-contrast: Ensure the contrast between foreground and background colors meets WCAG 2 AA minimum contrast ratio thresholds',
        '      1 element: .hint',
        '      https://dequeuniversity.com/rules/axe/4.10/color-contrast?application=playwright',
        '  ⚑ [violation/serious] html-has-lang: Ensure every HTML document has a lang attribute',
        '      1 element: html',
        '      https://dequeuniversity.com/rules/axe/4.10/html-has-lang?application=playwright',
        '  ⚑ [violation/critical] image-alt: Ensure <img> elements have alternative text or a role of none or presentation',
        '      1 element: img',
        '      https://dequeuniversity.com/rules/axe/4.10/image-alt?application=playwright',
        '',
      ].join('\n'),
    );
  });

  it('includes every finding and node in the result (--json)', async () => {
    const { result } = await scan(FIXTURE);
    expect(result.findings).toEqual(FIXTURE);
    expect(result.findings?.flatMap((f) => f.nodes)).toHaveLength(4);
  });

  it('shows the first three selectors and how many more there are', async () => {
    const many: AxeFinding = {
      ...FIXTURE.find((f) => f.id === 'image-alt')!,
      nodes: ['img[src="logo.png"]', 'img.hero', 'img#a', 'img#b', 'img#c'].map((t) => ({
        html: `<${t}>`,
        target: [t],
        failureSummary: 'no alt',
      })),
    };
    const { stdout, result } = await scan([many]);
    expect(stdout).toContain('      5 elements: img[src="logo.png"], img.hero, img#a (+2 more)\n');
    expect(result.findings?.[0]?.nodes).toHaveLength(5);
  });
});

describe('a11y report as evidence (live test: evidence bundles had no artifacts)', () => {
  it('records A11yReport.json as an artifact with its hash', async () => {
    const { result } = await scan(FIXTURE);
    const rows = storage.db
      .prepare('SELECT type, path, content_hash FROM artifacts WHERE workflow_id = ?')
      .all(result.workflowId) as Array<{ type: string; path: string; content_hash: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      type: 'A11yReport',
      path: `.qaira/specs/${result.workflowId}/A11yReport.json`,
    });
    expect(rows[0]!.content_hash).toBe(
      createHash('sha256')
        .update(readFileSync(path.join(cwd, rows[0]!.path)))
        .digest('hex'),
    );
  });
});

describe('a11y on a redirected page (live test: login redirect scanned silently)', () => {
  it('says where navigation ended', async () => {
    let stdout = '';
    const so = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout += typeof chunk === 'string' ? chunk : chunk.toString();
      return true;
    });
    try {
      await runA11y({
        cwd,
        url: 'https://shop.test/inventory.html',
        storage,
        noDefects: true,
        runAxe: async (o) => {
          o.onRedirect?.('https://shop.test/');
          return [];
        },
      });
    } finally {
      so.mockRestore();
    }
    expect(stdout).toContain('https://shop.test/inventory.html redirected to https://shop.test/');
  });

  it('names the axe tags when --tags replaces the WCAG level', async () => {
    let stdout = '';
    const so = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout += typeof chunk === 'string' ? chunk : chunk.toString();
      return true;
    });
    try {
      await runA11y({
        cwd,
        url: 'https://shop.test/',
        storage,
        noDefects: true,
        tags: ['wcag2a', 'best-practice'],
        runAxe: async () => [],
      });
    } finally {
      so.mockRestore();
    }
    expect(stdout).toContain('(axe tags: wcag2a, best-practice)');
  });
});
