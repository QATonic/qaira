/**
 * Defect 17: ground write.web on every same-origin page the scenarios reach,
 * within a page limit and a time budget.
 */
import { describe, expect, it } from 'vitest';
import { captureGroundingPages } from '../../../src/generation/grounding.js';

const ORIGIN = 'http://127.0.0.1:8765';

// The fixture: index.html reaches the dashboard only via an inline script.
const SITE: Record<string, string> = {
  [`${ORIGIN}/`]: '<a href="dashboard.html">dashboard.html</a><a href="index.html">index.html</a>',
  [`${ORIGIN}/index.html`]:
    "<form onsubmit='return doLogin()'><button data-testid='login-btn'>Log in</button></form>" +
    "<script>function doLogin(){ location.href='dashboard.html'; return false; }</script>",
  [`${ORIGIN}/dashboard.html`]:
    '<p data-testid="greeting">Hello, demo</p><a href="index.html">Sign out</a>',
};

function fakeCapture(opts: {
  site?: Record<string, string>;
  redirects?: Record<string, string>;
  failing?: string[];
  costMs?: number;
  clock?: { t: number };
}) {
  const site = opts.site ?? SITE;
  const calls: string[] = [];
  const capture = async ({ url, timeoutMs }: { url: string; cwd: string; timeoutMs?: number }) => {
    calls.push(url);
    if (opts.clock) opts.clock.t += opts.costMs ?? 0;
    expect(timeoutMs).toBeGreaterThan(0);
    if (opts.failing?.includes(url)) throw new Error('net::ERR_CONNECTION_REFUSED');
    const final = opts.redirects?.[url] ?? url;
    const html = site[final];
    return html === undefined ? null : { url: final, html };
  };
  return { capture, calls };
}

describe('captureGroundingPages', () => {
  it("captures the fixture's dashboard, reached through index.html's inline script", async () => {
    const { capture } = fakeCapture({});
    const r = await captureGroundingPages({
      baseUrl: `${ORIGIN}/index.html`,
      hints: [],
      capture,
      cwd: '.',
      maxPages: 5,
      budgetMs: 30_000,
    });
    expect(r.pages.map((p) => p.url)).toEqual([`${ORIGIN}/index.html`, `${ORIGIN}/dashboard.html`]);
    expect(r.failed).toEqual([]);
    expect(r.notCaptured).toEqual([]);
  });

  it('captures DesignSpec-mentioned pages before discovered links', async () => {
    const { capture } = fakeCapture({});
    const r = await captureGroundingPages({
      baseUrl: `${ORIGIN}/`,
      hints: [`${ORIGIN}/dashboard.html`],
      capture,
      cwd: '.',
      maxPages: 5,
      budgetMs: 30_000,
    });
    expect(r.pages.map((p) => p.url)).toEqual([
      `${ORIGIN}/`,
      `${ORIGIN}/dashboard.html`,
      `${ORIGIN}/index.html`,
    ]);
  });

  it('stops at the page limit and lists what it did not capture', async () => {
    const { capture } = fakeCapture({});
    const r = await captureGroundingPages({
      baseUrl: `${ORIGIN}/`,
      hints: [],
      capture,
      cwd: '.',
      maxPages: 1,
      budgetMs: 30_000,
    });
    expect(r.pages.map((p) => p.url)).toEqual([`${ORIGIN}/`]);
    expect(r.notCaptured).toEqual([`${ORIGIN}/dashboard.html`, `${ORIGIN}/index.html`]);
    expect(r.stoppedBy).toBe('page_limit');
  });

  it('stops when the time budget runs out', async () => {
    const clock = { t: 0 };
    const { capture } = fakeCapture({ clock, costMs: 6_000 });
    const r = await captureGroundingPages({
      baseUrl: `${ORIGIN}/index.html`,
      hints: [],
      capture,
      cwd: '.',
      maxPages: 5,
      budgetMs: 5_000,
      now: () => clock.t,
    });
    expect(r.pages).toHaveLength(1);
    expect(r.notCaptured).toEqual([`${ORIGIN}/dashboard.html`]);
    expect(r.stoppedBy).toBe('time_budget');
  });

  it('gives up immediately when the start page cannot be captured (app not running)', async () => {
    const { capture, calls } = fakeCapture({ failing: [`${ORIGIN}/index.html`] });
    const r = await captureGroundingPages({
      baseUrl: `${ORIGIN}/index.html`,
      hints: [`${ORIGIN}/dashboard.html`],
      capture,
      cwd: '.',
      maxPages: 5,
      budgetMs: 30_000,
    });
    expect(r.pages).toEqual([]);
    expect(calls).toEqual([`${ORIGIN}/index.html`]);
    expect(r.failed).toEqual([
      { url: `${ORIGIN}/index.html`, reason: expect.stringContaining('ERR_CONNECTION_REFUSED') },
    ]);
  });

  it('records a later page that fails, and keeps going', async () => {
    const { capture } = fakeCapture({ failing: [`${ORIGIN}/dashboard.html`] });
    const r = await captureGroundingPages({
      baseUrl: `${ORIGIN}/`,
      hints: [],
      capture,
      cwd: '.',
      maxPages: 5,
      budgetMs: 30_000,
    });
    expect(r.pages.map((p) => p.url)).toEqual([`${ORIGIN}/`, `${ORIGIN}/index.html`]);
    expect(r.failed.map((f) => f.url)).toEqual([`${ORIGIN}/dashboard.html`]);
  });

  it('reports a page that redirects elsewhere (e.g. to a login) as needing setup', async () => {
    const { capture } = fakeCapture({
      redirects: { [`${ORIGIN}/dashboard.html`]: `${ORIGIN}/index.html` },
    });
    const r = await captureGroundingPages({
      baseUrl: `${ORIGIN}/index.html`,
      hints: [],
      capture,
      cwd: '.',
      maxPages: 5,
      budgetMs: 30_000,
    });
    expect(r.pages.map((p) => p.url)).toEqual([`${ORIGIN}/index.html`]);
    expect(r.redirected).toEqual([{ url: `${ORIGIN}/dashboard.html`, to: `${ORIGIN}/index.html` }]);
  });

  it('never leaves the app origin', async () => {
    const { capture, calls } = fakeCapture({
      site: {
        [`${ORIGIN}/`]: '<a href="https://example.com/">out</a><a href="/in">in</a>',
        [`${ORIGIN}/in`]: '<p>in</p>',
      },
    });
    await captureGroundingPages({
      baseUrl: `${ORIGIN}/`,
      hints: ['https://example.com/hinted'],
      capture,
      cwd: '.',
      maxPages: 5,
      budgetMs: 30_000,
    });
    expect(calls.every((u) => u.startsWith(ORIGIN))).toBe(true);
  });
});

// Live test: guessed routes that return 404 ("nf") were grounded on as real
// pages, and the 15 s budget killed the first capture.
describe('captureGroundingPages — 404 pages and the start page', () => {
  it('skips a page that answers 4xx, and does not follow its links', async () => {
    const calls: string[] = [];
    const walk = await captureGroundingPages({
      baseUrl: `${ORIGIN}/`,
      hints: [`${ORIGIN}/dashboard`],
      cwd: '.',
      maxPages: 5,
      budgetMs: 60_000,
      capture: async ({ url }) => {
        calls.push(url);
        return url === `${ORIGIN}/dashboard`
          ? { url, html: '<a href="secret.html">x</a>nf', status: 404 }
          : { url, html: '<p>home</p>', status: 200 };
      },
    });
    expect(walk.pages.map((p) => p.url)).toEqual([`${ORIGIN}/`]);
    expect(walk.failed).toEqual([{ url: `${ORIGIN}/dashboard`, reason: 'HTTP 404' }]);
    expect(calls).not.toContain(`${ORIGIN}/secret.html`);
  });

  it('gives the start page at least 30 s even with a smaller budget', async () => {
    const timeouts: number[] = [];
    await captureGroundingPages({
      baseUrl: `${ORIGIN}/`,
      hints: [],
      cwd: '.',
      maxPages: 1,
      budgetMs: 5_000,
      capture: async ({ url, timeoutMs }) => {
        timeouts.push(timeoutMs ?? 0);
        return { url, html: '' };
      },
    });
    expect(timeouts[0]).toBeGreaterThanOrEqual(30_000);
  });
});

// OpenAI live run (Q8): a server answering "/" and "/index.html" with the same
// page was captured twice, costing a browser launch and doubling the prompt.
describe('captureGroundingPages — the same page at two URLs', () => {
  it('captures identical HTML once', async () => {
    const same = '<a href="index.html">home</a><a href="about.html">about</a>';
    const { capture } = fakeCapture({
      site: {
        [`${ORIGIN}/`]: same,
        [`${ORIGIN}/index.html`]: same,
        [`${ORIGIN}/about.html`]: '<p>about</p>',
      },
    });
    const r = await captureGroundingPages({
      baseUrl: `${ORIGIN}/`,
      hints: [],
      capture,
      cwd: '.',
      maxPages: 5,
      budgetMs: 30_000,
    });
    expect(r.pages.map((p) => p.url)).toEqual([`${ORIGIN}/`, `${ORIGIN}/about.html`]);
  });
});
