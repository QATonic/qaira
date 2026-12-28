import { spawn } from 'node:child_process';
import { resolveSpawn } from '../internal/resolve-shim.js';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { capturedChildEnv } from '../internal/child-env.js';

/**
 * Qaira-side limit on the HTML payload that flows into heal.locator.
 * Mirrors HEAL_LOCATOR_HTML_MAX_CHARS in the skill — reside here too
 * so callers can pre-truncate at capture time without importing the
 * skill module.
 */
export const PAGE_CAPTURE_HTML_MAX_CHARS = 50_000;

export interface PageSnapshot {
  /** Where navigation ended (differs from the requested URL after a redirect). */
  url: string;
  html: string;
  accessibilityTree?: unknown;
  /** HTTP status of the main document, when the capture reported one. */
  status?: number;
}

/** Time kept back from a capture's navigation for launching the browser. */
const BROWSER_LAUNCH_ALLOWANCE_MS = 5_000;

export class PageCaptureError extends Error {
  readonly code: string;
  override readonly cause?: unknown;

  constructor(code: string, message: string, opts: { cause?: unknown } = {}) {
    super(message);
    this.name = 'PageCaptureError';
    this.code = code;
    if (opts.cause !== undefined) this.cause = opts.cause;
  }
}

/**
 * Truncate HTML to `max` characters without breaking it mid-tag, per
 * the BuildPlan W5-T4 exit criterion. The cut point is rolled back to
 * just after the most recent `>` whenever the naive slice would land
 * inside an open `<...` token. A trailing `<!-- truncated -->`
 * sentinel makes the truncation visible to LLM consumers.
 *
 * Note: this only guarantees we don't cut THROUGH a tag. We don't
 * attempt to balance unclosed tags after the cut — for the heal.locator
 * use case the LLM only needs to see enough structure to identify the
 * salient element; trailing unclosed elements don't materially affect
 * its diagnosis.
 */
export function truncateHtmlSafe(html: string, max = PAGE_CAPTURE_HTML_MAX_CHARS): string {
  if (html.length <= max) return html;
  let slice = html.slice(0, max);
  const lastClose = slice.lastIndexOf('>');
  const lastOpen = slice.lastIndexOf('<');
  // If a `<` appears AFTER the last `>` in our slice, we're inside an
  // open tag — back up to just past the previous `>`.
  if (lastOpen > lastClose && lastClose >= 0) {
    slice = slice.slice(0, lastClose + 1);
  } else if (lastClose < 0) {
    // No `>` in the slice at all — there's no safe cut point. Return
    // an empty body + the sentinel so callers know the input wasn't
    // usable (this is degenerate; real captures always have tags).
    slice = '';
  }
  return slice + '\n<!-- truncated -->';
}

export interface CapturePageSnapshotOptions {
  /** URL to navigate to. */
  url: string;
  /** User project directory — capture script imports playwright from here. */
  cwd: string;
  /** Subprocess timeout (ms). Default 30s — Playwright launch is slow. */
  timeoutMs?: number;
  /**
   * Override the spawn command (mostly for tests). Defaults to
   * `['node', '<bundled-capture-page.mjs>']`. Tests substitute a stub
   * script that emits a fixed snapshot without needing playwright.
   */
  command?: readonly string[];
  /**
   * Maximum HTML chars surfaced (default
   * PAGE_CAPTURE_HTML_MAX_CHARS = 50_000). The capture itself
   * captures full HTML; we truncate here so the caller's downstream
   * (heal.locator skill) stays inside its budget.
   */
  maxHtmlChars?: number;
  /** Cancel signal — propagated to the capture child. */
  cancelSignal?: AbortSignal;
  /**
   * Absolute path of a Playwright storage state (cookies + local storage)
   * the capture browser starts with, so pages behind sign-in can be read.
   */
  storageState?: string;
  /**
   * When set, a page whose navigation ends on another origin (a redirect) is
   * refused instead of returned. The agent passes the app's origins.
   */
  allowedOrigins?: readonly string[];
}

/**
 * Locate the bundled capture-page.mjs script. After tsup builds the
 * runtime, the script lives in `dist/healing/scripts/capture-page.mjs`
 * (mirrored from src/ by `scripts/copy-capture-script.mjs`). When
 * running from source under vitest, the script lives in
 * `src/healing/scripts/capture-page.mjs`. Both layouts are supported.
 */
function defaultCaptureScriptPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // Try a few candidates — bundled (dist/) and source (src/) layouts.
  const candidates = [
    // tsup flattens src/healing/page-capture.ts to dist/index.js, so
    // `here` is dist/. The mirror lives at dist/healing/scripts/.
    path.resolve(here, 'healing', 'scripts', 'capture-page.mjs'),
    // Co-located when bundled to dist/healing/.
    path.resolve(here, 'scripts', 'capture-page.mjs'),
    // Source layout under vitest.
    path.resolve(here, 'scripts', 'capture-page.mjs'),
    path.resolve(here, '..', 'healing', 'scripts', 'capture-page.mjs'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  // Fall back to the most likely production path. spawnPlaywright
  // surfaces a clear PageCaptureError if the file isn't there.
  return candidates[0]!;
}

/**
 * Drive a headless Playwright session to capture {url, html,
 * accessibilityTree} for heal.locator. Spawns a Node subprocess that
 * dynamic-imports the user project's `playwright` package — we never
 * bundle playwright into @qaira/runtime.
 *
 * Per BuildPlan W5-T4: "Capture works on a local Playwright install"
 * + "Truncates HTML to 50KB without breaking it mid-tag". The HTML
 * truncation happens HERE (caller-side) via truncateHtmlSafe so the
 * capture script stays decoupled from the Qaira budget.
 *
 * Tests inject `command: ['node', stubScript]` so the test suite never
 * needs a real playwright install. The stub emits the same JSON shape.
 */
export async function capturePageSnapshot(opts: CapturePageSnapshotOptions): Promise<PageSnapshot> {
  const tmp = mkdtempSync(path.join(tmpdir(), 'qaira-capture-'));
  const out = path.join(tmp, 'snapshot.json');
  mkdirSync(tmp, { recursive: true });

  const timeoutMs = opts.timeoutMs ?? 30_000;
  const command = opts.command ?? ['node', defaultCaptureScriptPath()];
  if (command.length === 0) {
    rmSync(tmp, { recursive: true, force: true });
    throw new PageCaptureError(
      'qaira.page_capture.invalid_command',
      'capturePageSnapshot: command must have at least one element.',
    );
  }
  const [bin, ...args] = command;

  // Navigation gets less time than the whole subprocess, which also launches
  // a browser: a slow page then fails with a navigation timeout the user can
  // read, instead of the subprocess being killed (exit 124, live test).
  const env = capturedChildEnv({
    QAIRA_CAPTURE_URL: opts.url,
    QAIRA_CAPTURE_OUTPUT: out,
    QAIRA_CAPTURE_TIMEOUT_MS: String(Math.max(1_000, timeoutMs - BROWSER_LAUNCH_ALLOWANCE_MS)),
    // Always set, so a value inherited from the parent environment never applies.
    QAIRA_CAPTURE_STORAGE_STATE: opts.storageState ?? '',
    QAIRA_CAPTURE_ALLOWED_ORIGINS: (opts.allowedOrigins ?? []).join(','),
  });

  let result: { exitCode: number; stderr: string; timedOut: boolean };
  try {
    result = await spawnCapture(bin!, args, opts.cwd, env, {
      timeoutMs,
      ...(opts.cancelSignal !== undefined ? { cancelSignal: opts.cancelSignal } : {}),
    });
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    throw new PageCaptureError(
      'qaira.page_capture.spawn_failed',
      `Failed to spawn capture subprocess: ${(err as Error).message}. Is Playwright installed in the project?`,
      { cause: err },
    );
  }

  if (result.exitCode !== 0) {
    rmSync(tmp, { recursive: true, force: true });
    throw new PageCaptureError(
      'qaira.page_capture.subprocess_error',
      result.timedOut
        ? `page capture timed out after ${(timeoutMs / 1000).toFixed(1).replace(/\.0$/u, '')} s`
        : `page capture failed (exit ${result.exitCode})${captureErrorLine(result.stderr)}`,
    );
  }

  if (!existsSync(out)) {
    rmSync(tmp, { recursive: true, force: true });
    throw new PageCaptureError(
      'qaira.page_capture.no_output',
      `capture subprocess exited 0 but did not produce ${out}`,
    );
  }

  let parsed: PageSnapshot;
  try {
    parsed = JSON.parse(readFileSync(out, 'utf-8')) as PageSnapshot;
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    throw new PageCaptureError(
      'qaira.page_capture.invalid_json',
      `capture output is not valid JSON: ${(err as Error).message}`,
      { cause: err },
    );
  }

  rmSync(tmp, { recursive: true, force: true });

  // Truncate HTML to the Qaira budget without breaking mid-tag.
  const max = opts.maxHtmlChars ?? PAGE_CAPTURE_HTML_MAX_CHARS;
  const truncated = truncateHtmlSafe(parsed.html ?? '', max);
  return {
    url: parsed.url,
    html: truncated,
    ...(parsed.accessibilityTree !== undefined
      ? { accessibilityTree: parsed.accessibilityTree }
      : {}),
    ...(typeof parsed.status === 'number' ? { status: parsed.status } : {}),
  };
}

/**
 * The first line of a failed capture's stderr that says what went wrong,
 * without the stack frames below it (OpenAI live run: a 40-line stack was
 * printed for one unreachable page). Empty when stderr has nothing useful.
 */
function captureErrorLine(stderr: string): string {
  const line = stderr
    .split(/\r?\n/u)
    .map((l) => l.trim())
    .find(
      (l) =>
        l.length > 0 &&
        !l.startsWith('at ') &&
        !/^node:internal/u.test(l) &&
        !/^\^+$/u.test(l) &&
        !/^throw\b/u.test(l) &&
        !/^\S+:\d+$/u.test(l),
    );
  if (line === undefined) return '';
  return `: ${line.length > 300 ? `${line.slice(0, 297)}…` : line}`;
}

function spawnCapture(
  bin: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  opts: { timeoutMs: number; cancelSignal?: AbortSignal },
): Promise<{ exitCode: number; stderr: string; timedOut: boolean }> {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    // See internal/resolve-shim.ts (B1): resolve bin to absolute path
    // (wrapping .cmd in `cmd.exe /c`) so we never need shell:true.
    const r = resolveSpawn(bin, [...args]);
    const child = spawn(r.bin, [...r.args], {
      cwd,
      env,
      shell: false,
      windowsVerbatimArguments: r.windowsVerbatimArguments,
    });
    const stderrChunks: Buffer[] = [];
    let signalled = false;

    const timeout = setTimeout(() => {
      signalled = true;
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        /* secondary kill error */
      }
    }, opts.timeoutMs);
    timeout.unref?.();

    const onAbort = (): void => {
      signalled = true;
      try {
        child.kill('SIGTERM');
      } catch {
        /* same */
      }
    };
    if (opts.cancelSignal?.aborted) {
      onAbort();
    } else {
      opts.cancelSignal?.addEventListener('abort', onAbort, { once: true });
    }

    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.stdout.on('data', () => {
      /* discarded — the script writes JSON to OUTPUT, not stdout */
    });

    child.on('error', (err) => {
      clearTimeout(timeout);
      opts.cancelSignal?.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timeout);
      opts.cancelSignal?.removeEventListener('abort', onAbort);
      resolve({
        exitCode: typeof code === 'number' ? code : signalled ? 124 : -1,
        stderr: Buffer.concat(stderrChunks).toString('utf-8'),
        timedOut,
      });
    });
  });
}
