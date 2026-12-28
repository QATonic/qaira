import { spawn } from 'node:child_process';
import { resolveSpawn } from '../internal/resolve-shim.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ulid, type VisualBaseline, type VisualSnapshot } from '@qaira/shared';
import type { AuditLogger } from '../audit/audit-logger.js';
import type { Storage } from '../storage/db.js';
import { VisualBaselinesRepository } from '../storage/repositories/visual-baselines.js';
import { writeBaselineManifest } from './baseline-manifest.js';
import {
  cleanupCommittedBaselineUpdates,
  executeBaselineUpdate,
  type BaselineUpdateFaultPoint,
} from './baseline-update.js';
import { capturedChildEnv } from '../internal/child-env.js';
import { redirectedTo } from '../internal/redirect.js';

export class SnapshotCaptureError extends Error {
  readonly code: string;
  override readonly cause?: unknown;

  constructor(code: string, message: string, opts: { cause?: unknown } = {}) {
    super(message);
    this.name = 'SnapshotCaptureError';
    this.code = code;
    if (opts.cause !== undefined) this.cause = opts.cause;
  }
}

/**
 * Per-pair capture record. Useful for the CLI command's streaming
 * output — emit one of these per (snapshot, viewport) pair.
 */
export interface CapturedPair {
  snapshotId: string;
  snapshotName: string;
  route: string;
  viewport: string;
  imagePath: string;
  /** SHA-256 of the PNG bytes — used for deterministic diff against future runs. */
  sha256: string;
  /** Wall-clock duration of the screenshot subprocess (ms). */
  durationMs: number;
  /** Resulting baseline row id (the row written to visual_baselines). */
  baselineId: string;
  /** Where navigation ended when it was not the snapshot's route (a login redirect). */
  redirectedTo?: string;
}

export interface CaptureVisualBaselinesOptions {
  /** Project root (passed as cwd to the subprocess). */
  cwd: string;
  /** Workflow id used for audit + visual_baselines.workflow_id. */
  workflowId: string;
  /** Base URL — concatenated with each snapshot's `route`. */
  baseUrl: string;
  /** Snapshots to capture (output of design.visual). */
  snapshots: readonly VisualSnapshot[];
  /** Viewport dimensions, keyed by name. Snapshots reference these. */
  viewports: ReadonlyArray<{ name: string; width: number; height: number }>;
  storage: Storage;
  auditLogger: AuditLogger;
  /**
   * When true (the `--update` flag), an existing baseline for the same
   * (name, viewport) is REPLACED in place rather than inserted as a
   * duplicate. Without it, capture assumes no existing baseline (the CLI
   * guards that case up front) and inserts.
   */
  update?: boolean;
  /**
   * Override the baselines directory. Defaults to
   * `<cwd>/.qaira/baselines`. Tests pin this to a tmp dir.
   */
  baselinesDir?: string;
  /**
   * Override the spawn command (mostly for tests). Defaults to
   * `['node', '<bundled-capture-screenshot.mjs>']`.
   */
  command?: readonly string[];
  /** Per-pair subprocess timeout (ms). Default 60s. */
  timeoutMs?: number;
  /** Cancel signal — propagated to in-flight subprocess. */
  cancelSignal?: AbortSignal;
  /** Test-only crash injection for each baseline file transaction. */
  baselineUpdateFaultInjector?: (point: BaselineUpdateFaultPoint) => void;
}

export interface CaptureVisualBaselinesResult {
  /** Persisted visual_baselines rows, in capture order. */
  baselines: VisualBaseline[];
  /** Per-pair telemetry — same length as `baselines`. */
  perPair: CapturedPair[];
}

/**
 * Locate the bundled capture-screenshot.mjs script. After tsup bundles
 * the runtime to `dist/index.js`, the script lives at
 * `dist/visual/scripts/capture-screenshot.mjs` (mirrored from src/).
 * When running under vitest from source, it lives in
 * `src/visual/scripts/capture-screenshot.mjs`.
 */
function defaultCaptureScriptPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    // Bundled (tsup flattens src/visual/snapshot-capture.ts → dist/index.js).
    path.resolve(here, 'visual', 'scripts', 'capture-screenshot.mjs'),
    // Co-located fallback.
    path.resolve(here, 'scripts', 'capture-screenshot.mjs'),
    // Source layout under vitest.
    path.resolve(here, '..', 'visual', 'scripts', 'capture-screenshot.mjs'),
  ];
  for (const c of candidates) {
    if (existsSync(c)) return c;
  }
  return candidates[0]!;
}

/**
 * Sanitise a snapshot name for use as a filesystem path segment. The
 * design.visual schema doesn't constrain `name` to filesystem-safe
 * characters; we replace anything outside `[a-z0-9_-]` with `-` and
 * lowercase the result so two captures with equivalent names produce
 * the same file path.
 */
function safeName(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 120) || 'snapshot'
  );
}

function sha256Hex(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex');
}

/**
 * Drive Playwright headless to capture every (snapshot, viewport) pair
 * declared in the input. Per BuildPlan W6-T2:
 *
 *   - For each VisualSnapshot, navigate to baseUrl + snapshot.route
 *     at each viewport listed on the snapshot, take a PNG screenshot
 *     with `animations: 'disabled'` for stability, and persist under
 *     `.qaira/baselines/<viewport>/<sanitised-name>.png`.
 *   - Insert one `visual_baselines` row per pair.
 *   - Write an `artifact.created` audit event per pair carrying the
 *     SHA-256 of the PNG bytes — same input + same Playwright =
 *     same SHA, which is the W6-T2 determinism contract.
 *
 * Setup steps from design.visual (e.g. "Click Submit without entering
 * anything") are NOT executed by this v0.1 capture; they describe what
 * a test author should do to reach the state. This module captures
 * the LANDING state at the route. A future ticket can add a setup-
 * step interpreter when we have a clearer execution contract.
 *
 * Tests inject `command: ['node', stubScript]` so the suite never
 * needs a real Playwright install. The stub emits deterministic PNG
 * bytes per (viewport, name) pair.
 */
export async function captureVisualBaselines(
  opts: CaptureVisualBaselinesOptions,
): Promise<CaptureVisualBaselinesResult> {
  if (opts.snapshots.length === 0) {
    return { baselines: [], perPair: [] };
  }
  const command = opts.command ?? ['node', defaultCaptureScriptPath()];
  if (command.length === 0) {
    throw new SnapshotCaptureError(
      'qaira.visual_capture.invalid_command',
      'captureVisualBaselines: command must have at least one element.',
    );
  }
  const [bin, ...args] = command;

  const baselinesDir = opts.baselinesDir ?? path.join(opts.cwd, '.qaira', 'baselines');
  const repo = new VisualBaselinesRepository(opts.storage.db);
  cleanupCommittedBaselineUpdates(opts.cwd, opts.auditLogger);

  // Index viewports by name for O(1) dimension lookup. Reject snapshots
  // that reference an undeclared viewport name up front — better to
  // fail fast than to ENOENT the script with a confusing arg error.
  const viewportByName = new Map(opts.viewports.map((v) => [v.name, v] as const));

  const baselines: VisualBaseline[] = [];
  const perPair: CapturedPair[] = [];

  for (const snapshot of opts.snapshots) {
    if (snapshot.viewports.length === 0) {
      throw new SnapshotCaptureError(
        'qaira.visual_capture.snapshot_no_viewports',
        `snapshot "${snapshot.name}" lists no viewports.`,
      );
    }
    for (const viewportName of snapshot.viewports) {
      const dim = viewportByName.get(viewportName);
      if (!dim) {
        throw new SnapshotCaptureError(
          'qaira.visual_capture.unknown_viewport',
          `snapshot "${snapshot.name}" references unknown viewport "${viewportName}".`,
        );
      }
      // Stored relative path uses posix separators so the DB stays
      // platform-portable (Windows captures round-trip on macOS/Linux
      // readers and vice versa).
      const relImagePath = ['.qaira', 'baselines', dim.name, `${safeName(snapshot.name)}.png`].join(
        '/',
      );
      const absImagePath = path.join(baselinesDir, dim.name, `${safeName(snapshot.name)}.png`);
      const captureImagePath = path.join(
        opts.cwd,
        '.qaira',
        'recovery',
        'snapshot-captures',
        safeName(opts.workflowId),
        dim.name,
        `${safeName(snapshot.name)}.png`,
      );
      mkdirSync(path.dirname(captureImagePath), { recursive: true });

      const requestedUrl = joinUrl(opts.baseUrl, snapshot.route);
      const env = capturedChildEnv({
        QAIRA_SCREENSHOT_URL: requestedUrl,
        QAIRA_SCREENSHOT_OUTPUT: captureImagePath,
        QAIRA_SCREENSHOT_VIEWPORT_W: String(dim.width),
        QAIRA_SCREENSHOT_VIEWPORT_H: String(dim.height),
        QAIRA_SCREENSHOT_TIMEOUT_MS: String(opts.timeoutMs ?? 60_000),
      });

      const start = Date.now();
      try {
        await spawnCapture(bin!, args, opts.cwd, env, {
          timeoutMs: opts.timeoutMs ?? 60_000,
          ...(opts.cancelSignal !== undefined ? { cancelSignal: opts.cancelSignal } : {}),
        });
      } catch (err) {
        throw new SnapshotCaptureError(
          'qaira.visual_capture.subprocess_error',
          `screenshot failed for ${snapshot.name}@${dim.name}: ${(err as Error).message}`,
          { cause: err },
        );
      }
      const durationMs = Date.now() - start;

      if (!existsSync(captureImagePath)) {
        throw new SnapshotCaptureError(
          'qaira.visual_capture.no_output',
          `screenshot subprocess exited 0 but did not produce ${captureImagePath}`,
        );
      }
      const stat = statSync(captureImagePath);
      if (stat.size === 0) {
        throw new SnapshotCaptureError(
          'qaira.visual_capture.empty_output',
          `screenshot output is empty: ${captureImagePath}`,
        );
      }

      const bytes = readFileSync(captureImagePath);
      const sha = sha256Hex(bytes);
      // The screenshot script records where navigation ended (live test: a
      // login redirect was recorded as the inventory baseline, silently).
      const finalUrlPath = `${captureImagePath}.final-url`;
      const redirect = existsSync(finalUrlPath)
        ? redirectedTo(requestedUrl, readFileSync(finalUrlPath, 'utf-8').trim())
        : null;
      rmSync(finalUrlPath, { force: true });

      const existing = repo.findByNameViewport(snapshot.name, dim.name);
      const baselineId = existing?.id ?? ulid();
      const approvedAt = new Date().toISOString();
      const baselineInput = {
        id: baselineId,
        snapshotId: snapshot.id,
        name: snapshot.name,
        route: snapshot.route,
        state: snapshot.state ?? null,
        viewport: dim.name,
        imagePath: relImagePath,
        approvedAt,
        approvedBy: null,
        workflowId: opts.workflowId,
      };
      let row: VisualBaseline | null = null;
      const update = executeBaselineUpdate({
        projectRoot: opts.cwd,
        workflowId: opts.workflowId,
        baselineId,
        sourceId: `${snapshot.id}:${dim.name}`,
        sourceImagePath: captureImagePath,
        targetImagePath: absImagePath,
        actor: 'system',
        reason: opts.update === true ? 'snapshot.capture:update' : 'snapshot.capture:create',
        storage: opts.storage,
        auditLogger: opts.auditLogger,
        event: opts.update === true ? 'artifact.updated' : 'artifact.created',
        eventPayload: {
          baselineId,
          snapshotId: snapshot.id,
          name: snapshot.name,
          viewport: dim.name,
          imagePath: relImagePath,
          sha256: sha,
          bytes: stat.size,
          durationMs,
          action: opts.update === true ? 'update' : 'create',
        },
        commitDatabase: (prepared) => {
          const exactInput = {
            ...baselineInput,
            approvedAt: prepared.preparedAt,
            workflowId: prepared.workflowId,
          };
          row = opts.update === true ? repo.upsert(exactInput) : repo.create(exactInput);
        },
        ...(opts.baselineUpdateFaultInjector !== undefined
          ? { faultInjector: opts.baselineUpdateFaultInjector }
          : {}),
      });
      row ??= repo.findById(baselineId);
      if (row === null) {
        throw new SnapshotCaptureError(
          'qaira.visual_capture.commit_missing',
          `baseline ${baselineId} was journaled but its database row is missing.`,
        );
      }
      baselines.push(row);
      rmSync(captureImagePath, { force: true });

      perPair.push({
        snapshotId: snapshot.id,
        snapshotName: snapshot.name,
        route: snapshot.route,
        viewport: dim.name,
        imagePath: relImagePath,
        sha256: update.sourceSha256,
        durationMs,
        baselineId,
        ...(redirect !== null ? { redirectedTo: redirect } : {}),
      });
    }
  }

  // Keep the committed index of baselines in step, so a fresh clone can rebuild its rows.
  if (baselines.length > 0) writeBaselineManifest({ projectRoot: opts.cwd, storage: opts.storage });
  return { baselines, perPair };
}

/**
 * Concatenate `baseUrl` + `route` without producing a double-slash or
 * dropping the route's prefix. Mirrors the URL semantics qaira test +
 * qaira run already use.
 */
export function joinUrl(baseUrl: string, route: string): string {
  if (route.startsWith('http://') || route.startsWith('https://')) return route;
  if (baseUrl.length === 0) return route;
  const base = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;
  const r = route.startsWith('/') ? route : `/${route}`;
  return base + r;
}

function spawnCapture(
  bin: string,
  args: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  opts: { timeoutMs: number; cancelSignal?: AbortSignal },
): Promise<{ exitCode: number; stderr: string }> {
  return new Promise((resolve, reject) => {
    // See internal/resolve-shim.ts (B1) for the cross-platform spawn
    // semantics — never shell:true.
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
      /* discard — the script writes the PNG to OUTPUT, not stdout */
    });

    child.on('error', (err) => {
      clearTimeout(timeout);
      opts.cancelSignal?.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.on('close', (code) => {
      clearTimeout(timeout);
      opts.cancelSignal?.removeEventListener('abort', onAbort);
      const stderr = Buffer.concat(stderrChunks).toString('utf-8');
      if (typeof code === 'number' && code !== 0) {
        reject(
          new Error(
            `subprocess exited ${code}${stderr.trim().length > 0 ? `: ${stderr.trim()}` : ''}`,
          ),
        );
        return;
      }
      if (signalled && code === null) {
        reject(new Error('subprocess killed (timeout or cancel)'));
        return;
      }
      resolve({
        exitCode: typeof code === 'number' ? code : -1,
        stderr,
      });
    });
  });
}
