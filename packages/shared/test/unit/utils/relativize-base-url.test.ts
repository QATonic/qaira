/**
 * Defect 16: generated code must not hard-code the capture environment's origin.
 */
import { describe, expect, it } from 'vitest';
import { relativizeBaseUrl } from '../../../src/utils/relativize-base-url.js';

const BASE = 'http://127.0.0.1:8765';

describe('relativizeBaseUrl', () => {
  it("rewrites LoginPage.po.ts's goto to a relative path", () => {
    const r = relativizeBaseUrl(
      "    await this.page.goto('http://127.0.0.1:8765/index.html');",
      BASE,
    );
    expect(r.contents).toBe("    await this.page.goto('/index.html');");
    expect(r.count).toBe(1);
  });

  it('handles double quotes, template literals, query strings, fragments and the bare origin', () => {
    const src = [
      'goto("http://127.0.0.1:8765/a?x=1")',
      'goto(`http://127.0.0.1:8765/b#top`)',
      "goto('http://127.0.0.1:8765')",
      "static readonly DASHBOARD_URL = 'http://127.0.0.1:8765/dashboard.html';",
      "await expect(page).toHaveURL('http://127.0.0.1:8765/dashboard.html');",
    ].join('\n');
    const r = relativizeBaseUrl(src, BASE);
    expect(r.contents).toBe(
      [
        'goto("/a?x=1")',
        'goto(`/b#top`)',
        "goto('/')",
        "static readonly DASHBOARD_URL = '/dashboard.html';",
        "await expect(page).toHaveURL('/dashboard.html');",
      ].join('\n'),
    );
    expect(r.count).toBe(5);
  });

  it('uses the origin even when app.baseUrl has a path, and matches it case-insensitively', () => {
    const r = relativizeBaseUrl("goto('HTTP://127.0.0.1:8765/app/login')", `${BASE}/app/`);
    expect(r.contents).toBe("goto('/app/login')");
  });

  it('leaves other origins, look-alike hosts, and baseURL settings alone', () => {
    const src = [
      "goto('https://example.com/login')",
      "goto('http://127.0.0.1:87650/x')",
      "goto('http://127.0.0.1:8765.evil.test/x')",
      "test.use({ baseURL: 'http://127.0.0.1:8765' });",
      "use: { baseURL: process.env.BASE_URL ?? 'http://127.0.0.1:8765' }",
    ].join('\n');
    const r = relativizeBaseUrl(src, BASE);
    expect(r.contents).toBe(src);
    expect(r.count).toBe(0);
  });

  it('is a no-op for a missing or invalid base URL', () => {
    expect(relativizeBaseUrl("goto('http://127.0.0.1:8765/x')", '').count).toBe(0);
    expect(relativizeBaseUrl("goto('http://127.0.0.1:8765/x')", 'not a url').count).toBe(0);
  });
});
