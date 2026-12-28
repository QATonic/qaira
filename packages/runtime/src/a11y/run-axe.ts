import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveSpawn } from '../internal/resolve-shim.js';
import { capturedChildEnv } from '../internal/child-env.js';
import { redirectedTo } from '../internal/redirect.js';

/**
 * Which axe bucket a finding came from:
 *   violation     — an undeniable WCAG defect (gates the build).
 *   incomplete    — axe couldn't be certain; needs MANUAL review
 *                   (e.g. contrast behind a background image). Reported
 *                   but does NOT gate.
 *   best_practice — a recommendation, not a WCAG break (only present
 *                   when the user opts into the 'best-practice' tag).
 *                   Reported but does NOT gate.
 */
export type AxeFindingKind = 'violation' | 'incomplete' | 'best_practice';

/**
 * One axe-core finding as emitted by `@axe-core/playwright`, tagged with
 * its bucket. The deterministic source of truth — the `audit.a11y` skill
 * triages these, it does not invent them.
 */
export interface AxeFinding {
  /** axe bucket; defaults to 'violation' for back-compat parsing. */
  kind: AxeFindingKind;
  id: string;
  impact: 'critical' | 'serious' | 'moderate' | 'minor' | null;
  description: string;
  help: string;
  helpUrl: string;
  tags: string[];
  nodes: Array<{
    html: string;
    target: string[];
    failureSummary: string;
  }>;
}

/** @deprecated use AxeFinding — kept as an alias for back-compat. */
export type AxeViolation = AxeFinding;

export class AxeRunError extends Error {
  readonly code: string;
  override readonly cause?: unknown;

  constructor(code: string, message: string, opts: { cause?: unknown } = {}) {
    super(message);
    this.name = 'AxeRunError';
    this.code = code;
    if (opts.cause !== undefined) this.cause = opts.cause;
  }
}

export interface RunAxeOptions {
  /** URL to scan. */
  url: string;
  /** User project directory — the runner imports @axe-core/playwright from here. */
  cwd: string;
  /** Subprocess timeout (ms). Default 45s — axe injection + scan is slow. */
  timeoutMs?: number;
  /** axe tags to constrain the scan (default ['wcag2a', 'wcag2aa']). */
  tags?: readonly string[];
  /**
   * Override the spawn command (mostly for tests). Defaults to
   * `['node', '<bundled-axe-runner.mjs>']`. Tests substitute a stub
   * script that emits a fixed violations array without needing axe.
   */
  command?: readonly string[];
  /** Cancel signal — propagated to the subprocess. */
  cancelSignal?: AbortSignal;
  /** Called with the page navigation ended on, when it differs from `url` (a redirect). */
  onRedirect?: (finalUrl: string) => void;
  /** When set, a scan whose navigation ends on another origin is refused. */
  allowedOrigins?: readonly string[];
}

/**
 * Locate the bundled axe-runner.mjs. Mirrors defaultCaptureScriptPath()
 * in page-capture.ts: tsup flattens src to dist/index.js, so the mirror
 * lives at dist/a11y/scripts/axe-runner.mjs (copied by the build's
 * copy-* step). Source layout (vitest) is src/a11y/scripts/.
 */
function defaultAxeScriptPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, 'a11y', 'scripts', 'axe-runner.mjs'),
    path.resolve(here, 'scripts', 'axe-runner.mjs'),
    path.resolve(here, '..', 'a11y', 'scripts', 'axe-runner.mjs'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return candidates[0]!;
}

/**
 * Run a deterministic axe-core accessibility scan against `url` by
 * spawning a Node subprocess that dynamic-imports the user project's
 * `@axe-core/playwright` (we never bundle it — same model as Playwright).
 *
 * Returns axe's findings (violations + incomplete, each tagged with its
 * `kind`). Throws `AxeRunError` with a specific code on failure:
 *   - qaira.axe.deps_missing  → @axe-core/playwright / playwright absent (exit 3)
 *   - qaira.axe.subprocess_error → navigation/scan failure (exit 4 or nonzero)
 *   - qaira.axe.no_output / invalid_json → unexpected subprocess result
 *
 * Tests inject `command: ['node', stubScript]` so the suite never needs
 * a real axe install.
 */
export async function runAxe(opts: RunAxeOptions): Promise<AxeFinding[]> {
  const tmp = mkdtempSync(path.join(tmpdir(), 'qaira-axe-'));
  const out = path.join(tmp, 'findings.json');
  mkdirSync(tmp, { recursive: true });

  const timeoutMs = opts.timeoutMs ?? 45_000;
  const command = opts.command ?? ['node', defaultAxeScriptPath()];
  if (command.length === 0) {
    rmSync(tmp, { recursive: true, force: true });
    throw new AxeRunError(
      'qaira.axe.invalid_command',
      'runAxe: command must have at least one element.',
    );
  }
  const [bin, ...args] = command;
  const tags = (opts.tags ?? ['wcag2a', 'wcag2aa']).join(',');

  const env = capturedChildEnv({
    QAIRA_AXE_URL: opts.url,
    QAIRA_AXE_ALLOWED_ORIGINS: (opts.allowedOrigins ?? []).join(','),
    QAIRA_AXE_OUTPUT: out,
    QAIRA_AXE_TIMEOUT_MS: String(timeoutMs),
    QAIRA_AXE_TAGS: tags,
  });

  let result: { exitCode: number; stderr: string };
  try {
    result = await spawnAxe(bin!, args, opts.cwd, env, {
      timeoutMs,
      ...(opts.cancelSignal !== undefined ? { cancelSignal: opts.cancelSignal } : {}),
    });
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    throw new AxeRunError(
      'qaira.axe.spawn_failed',
      `Failed to spawn the axe subprocess: ${(err as Error).message}.`,
      { cause: err },
    );
  }

  if (result.exitCode !== 0) {
    const stderr = result.stderr.trim();
    rmSync(tmp, { recursive: true, force: true });
    // Exit 3 from the runner = deps not installed. Surface a distinct,
    // actionable code so the CLI can print the install hint.
    if (result.exitCode === 3) {
      throw new AxeRunError(
        'qaira.axe.deps_missing',
        '@axe-core/playwright (and playwright) are not installed in this project. ' +
          'Install them with `npm i -D @axe-core/playwright`.',
      );
    }
    throw new AxeRunError(
      'qaira.axe.subprocess_error',
      `axe subprocess exited ${result.exitCode}${stderr.length > 0 ? `: ${stderr}` : ''}`,
    );
  }

  if (!existsSync(out)) {
    rmSync(tmp, { recursive: true, force: true });
    throw new AxeRunError(
      'qaira.axe.no_output',
      `axe subprocess exited 0 but did not produce ${out}`,
    );
  }

  let parsed: { url?: string; findings?: AxeFinding[]; violations?: AxeFinding[] };
  try {
    parsed = JSON.parse(readFileSync(out, 'utf-8')) as {
      url?: string;
      findings?: AxeFinding[];
      violations?: AxeFinding[];
    };
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    throw new AxeRunError(
      'qaira.axe.invalid_json',
      `axe output is not valid JSON: ${(err as Error).message}`,
      { cause: err },
    );
  }

  rmSync(tmp, { recursive: true, force: true });
  const finalUrl = (parsed as { finalUrl?: unknown }).finalUrl;
  if (typeof finalUrl === 'string') {
    const redirect = redirectedTo(opts.url, finalUrl);
    if (redirect !== null) opts.onRedirect?.(redirect);
  }
  // Prefer the new `findings` shape; fall back to a bare `violations`
  // array (older stub/runner) and default each to kind='violation'.
  const raw = Array.isArray(parsed.findings)
    ? parsed.findings
    : Array.isArray(parsed.violations)
      ? parsed.violations
      : [];
  return raw.map((f) => ({ ...f, kind: f.kind ?? 'violation' }));
}

function spawnAxe(
  bin: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  opts: { timeoutMs: number; cancelSignal?: AbortSignal },
): Promise<{ exitCode: number; stderr: string }> {
  return new Promise((resolve, reject) => {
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
      });
    });
  });
}
