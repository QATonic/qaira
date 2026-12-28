import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  capturePageSnapshot,
  PageCaptureError,
  PAGE_CAPTURE_HTML_MAX_CHARS,
  truncateHtmlSafe,
} from '../../../src/healing/page-capture.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const stubScript = path.resolve(__dirname, '../../fixtures/capture/stub-capture.mjs');

// Environment set by a test is undone even when that test times out: a leaked
// stub variable made later capture tests fail on a loaded machine.
afterEach(() => {
  vi.unstubAllEnvs();
});

// ── truncateHtmlSafe ───────────────────────────────────────────────

describe('truncateHtmlSafe', () => {
  it('returns input unchanged when shorter than the budget', () => {
    expect(truncateHtmlSafe('<small/>')).toBe('<small/>');
  });

  it('default budget is 50_000 chars (BuildPlan W5-T4: ≤ 50KB)', () => {
    expect(PAGE_CAPTURE_HTML_MAX_CHARS).toBe(50_000);
  });

  it('truncates when over budget and appends a sentinel', () => {
    const html = '<html><body>' + 'x'.repeat(60_000) + '</body></html>';
    const out = truncateHtmlSafe(html);
    expect(out.length).toBeLessThan(html.length);
    expect(out).toMatch(/<!-- truncated -->$/);
  });

  it('does not cut MID-TAG — never produces an unclosed `<...` tail (BuildPlan W5-T4 exit criterion)', () => {
    // Construct HTML where a 50KB-naive cut would land inside an
    // open tag. Each `<button data-testid="btn-N">` is 30+ chars; we
    // pad until the next tag would straddle the budget.
    const buttons = Array.from(
      { length: 2_000 },
      (_, i) => `<button data-testid="btn-${i}">x</button>`,
    ).join('');
    const html = '<html><body>' + buttons + '</body></html>';
    expect(html.length).toBeGreaterThan(PAGE_CAPTURE_HTML_MAX_CHARS);

    const out = truncateHtmlSafe(html);
    // The truncation marker is on its own line; strip it and verify
    // the remaining body never has an unclosed `<` after the last `>`.
    const beforeMarker = out.replace(/\n<!-- truncated -->$/, '');
    const lastClose = beforeMarker.lastIndexOf('>');
    const lastOpen = beforeMarker.lastIndexOf('<');
    expect(lastOpen).toBeLessThan(lastClose); // no orphan open tag
  });

  it('honours a custom max-chars argument', () => {
    expect(truncateHtmlSafe('<a></a>aaaaaa', 6)).toMatch(/<!-- truncated -->$/);
  });

  it('mid-tag rollback example: cut inside `<button data-testi…` rolls back to the prior `>`', () => {
    // Hand-crafted: the slice point lands one char inside `<button …`.
    // 1 char `>`, 36-char tag = 37 boundary; cap at 38.
    const html = `<a></a><button data-testid="x">y</button>`;
    // Index 38 lies inside `data-testid="x">`; let's see — actually the
    // dynamic check is the contract: `lastOpen > lastClose` triggers
    // rollback. Pick a budget that lands mid-tag and assert no `<...`
    // remains.
    const out = truncateHtmlSafe(html, 12);
    const beforeMarker = out.replace(/\n<!-- truncated -->$/, '');
    expect(beforeMarker.lastIndexOf('<')).toBeLessThan(beforeMarker.lastIndexOf('>') + 1);
    expect(beforeMarker.endsWith('>')).toBe(true);
  });

  it('returns empty body + sentinel when there is no `>` in the slice at all', () => {
    // Pathological input: a single open tag longer than the budget.
    const html = '<' + 'a'.repeat(100);
    expect(truncateHtmlSafe(html, 20)).toBe('\n<!-- truncated -->');
  });
});

// ── capturePageSnapshot via stub script ────────────────────────────

describe('capturePageSnapshot — stub subprocess', () => {
  it('passes the storage state to the capture, and never an inherited one', async () => {
    vi.stubEnv('QAIRA_STUB_CAPTURE_ECHO_STORAGE', '1');
    vi.stubEnv('QAIRA_CAPTURE_STORAGE_STATE', '/elsewhere/state.json');
    const signedIn = await capturePageSnapshot({
      url: 'https://example.com/account',
      cwd: __dirname,
      command: ['node', stubScript],
      storageState: '/project/.auth/user.json',
    });
    expect(signedIn.html).toBe('<p>/project/.auth/user.json</p>');
    const plain = await capturePageSnapshot({
      url: 'https://example.com/account',
      cwd: __dirname,
      command: ['node', stubScript],
    });
    expect(plain.html).toBe('<p></p>');
  });

  it('returns the snapshot JSON written by the subprocess', async () => {
    const result = await capturePageSnapshot({
      url: 'https://example.com/foo',
      cwd: __dirname,
      command: ['node', stubScript],
    });
    expect(result.url).toBe('https://example.com/foo');
    expect(result.html).toContain('<button data-testid=');
    expect(result.accessibilityTree).toEqual({ role: 'main', name: 'stub' });
  });

  it('truncates the captured HTML to the configured budget', async () => {
    // Stub default emits ~60KB; truncateHtmlSafe should bring it under 50KB.
    const result = await capturePageSnapshot({
      url: 'https://example.com/foo',
      cwd: __dirname,
      command: ['node', stubScript],
    });
    expect(result.html.length).toBeLessThanOrEqual(
      PAGE_CAPTURE_HTML_MAX_CHARS + '\n<!-- truncated -->'.length,
    );
    expect(result.html).toMatch(/<!-- truncated -->$/);
  });

  it('honours a custom maxHtmlChars budget', async () => {
    const result = await capturePageSnapshot({
      url: 'https://example.com/foo',
      cwd: __dirname,
      command: ['node', stubScript],
      maxHtmlChars: 200,
    });
    expect(result.html.length).toBeLessThanOrEqual(200 + '\n<!-- truncated -->'.length);
  });

  it('does NOT truncate when the captured HTML is small', async () => {
    const result = await capturePageSnapshot({
      url: 'https://example.com/foo',
      cwd: __dirname,
      command: ['node', stubScript],
      maxHtmlChars: 50_000,
    });
    void result;
    // Re-run with a tiny html env override.
    vi.stubEnv('QAIRA_STUB_CAPTURE_HTML', '<small/>');
    const r = await capturePageSnapshot({
      url: 'https://example.com/foo',
      cwd: __dirname,
      command: ['node', stubScript],
    });
    expect(r.html).toBe('<small/>');
    expect(r.html).not.toContain('truncated');
  });
});

// ── Subprocess error paths ────────────────────────────────────────

describe('capturePageSnapshot — subprocess errors', () => {
  it('throws PageCaptureError(spawn_failed) when the binary is missing', async () => {
    await expect(
      capturePageSnapshot({
        url: 'https://example.com/foo',
        cwd: __dirname,
        command: ['definitely-not-a-real-binary-zzz'],
      }),
    ).rejects.toBeInstanceOf(PageCaptureError);
  });

  it('throws PageCaptureError(invalid_command) when command is empty', async () => {
    await expect(
      capturePageSnapshot({
        url: 'https://example.com/foo',
        cwd: __dirname,
        command: [],
      }),
    ).rejects.toMatchObject({ code: 'qaira.page_capture.invalid_command' });
  });

  it('throws PageCaptureError(subprocess_error) when the subprocess exits nonzero', async () => {
    const original = process.env.QAIRA_STUB_CAPTURE_EXIT;
    process.env.QAIRA_STUB_CAPTURE_EXIT = '7';
    try {
      await expect(
        capturePageSnapshot({
          url: 'https://example.com/foo',
          cwd: __dirname,
          command: ['node', stubScript],
        }),
      ).rejects.toMatchObject({ code: 'qaira.page_capture.subprocess_error' });
    } finally {
      if (original === undefined) delete process.env.QAIRA_STUB_CAPTURE_EXIT;
      else process.env.QAIRA_STUB_CAPTURE_EXIT = original;
    }
  });

  it('throws PageCaptureError(no_output) when the subprocess succeeds but writes nothing', async () => {
    const original = process.env.QAIRA_STUB_CAPTURE_OMIT_OUTPUT;
    process.env.QAIRA_STUB_CAPTURE_OMIT_OUTPUT = '1';
    try {
      await expect(
        capturePageSnapshot({
          url: 'https://example.com/foo',
          cwd: __dirname,
          command: ['node', stubScript],
        }),
      ).rejects.toMatchObject({ code: 'qaira.page_capture.no_output' });
    } finally {
      if (original === undefined) delete process.env.QAIRA_STUB_CAPTURE_OMIT_OUTPUT;
      else process.env.QAIRA_STUB_CAPTURE_OMIT_OUTPUT = original;
    }
  });

  it('throws PageCaptureError(invalid_json) when the subprocess writes garbage', async () => {
    const original = process.env.QAIRA_STUB_CAPTURE_BAD_JSON;
    process.env.QAIRA_STUB_CAPTURE_BAD_JSON = '1';
    try {
      await expect(
        capturePageSnapshot({
          url: 'https://example.com/foo',
          cwd: __dirname,
          command: ['node', stubScript],
        }),
      ).rejects.toMatchObject({ code: 'qaira.page_capture.invalid_json' });
    } finally {
      if (original === undefined) delete process.env.QAIRA_STUB_CAPTURE_BAD_JSON;
      else process.env.QAIRA_STUB_CAPTURE_BAD_JSON = original;
    }
  });
});
