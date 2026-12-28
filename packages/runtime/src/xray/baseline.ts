import type { NetRunRow, NetRequestRow } from '@qaira/shared';
import { NetRunsRepository } from '../storage/repositories/net-runs.js';
import { NetRequestsRepository } from '../storage/repositories/net-requests.js';
import type { SqliteDatabase } from '../storage/sqlite.js';

// Baseline selection + the causal-graph projection the diff engine compares.
//
// Baseline = the pinned run for a (test_id, browser), else the most recent GREEN
// run (spec §8). The baseline's "scope" is its causal graph: per identity key,
// the status + shape/value hashes that a healthy run produces. The diff engine
// compares a candidate run's graph against this.

/** One entry in a run's causal graph: a request identity + its observable state. */
export interface GraphEntry {
  identityKey: string;
  stepId: string | null;
  attribution: string;
  method: string;
  status: number | null;
  errorText: string | null;
  shapeHash: string | null;
  respHash: string | null;
  /** How many times this identity+status appeared (retries collapse here). */
  count: number;
}

/** A run's causal graph: identity key → collapsed entry. */
export type RunGraph = Map<string, GraphEntry>;

/** Static files: content-hashed names and CDN fonts are not the app's contract. */
const STATIC_MIME =
  /^(?:image|font|audio|video)\/|^text\/css\b|javascript\b|^application\/wasm\b/iu;
const STATIC_PATH =
  /\.(?:m?js|css|map|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf|eot|mp4|webm|mp3|wasm)$/iu;

/** Whether a captured request is a static asset (script, style, image, font, media). */
export function isStaticAsset(r: Pick<NetRequestRow, 'mime' | 'urlRaw'>): boolean {
  if (r.mime !== null && STATIC_MIME.test(r.mime)) return true;
  try {
    return STATIC_PATH.test(new URL(r.urlRaw).pathname);
  } catch {
    return false;
  }
}

/**
 * Build the causal graph for a run from its persisted requests. Static assets
 * are left out: a new bundle hash or image read as an added/removed call
 * (OpenAI live run), while the graph is meant to hold the backend contract.
 */
export function buildRunGraph(requests: readonly NetRequestRow[]): RunGraph {
  const graph: RunGraph = new Map();
  for (const r of requests) {
    if (isStaticAsset(r)) continue;
    const key = r.identityKey;
    const existing = graph.get(key);
    if (existing === undefined) {
      graph.set(key, {
        identityKey: r.identityKey,
        stepId: r.stepId,
        attribution: r.attribution,
        method: r.method,
        status: r.status,
        errorText: r.errorText,
        shapeHash: r.shapeHash,
        respHash: r.respHash,
        count: 1,
      });
    } else {
      // Same identity again within the run → collapse, count up. Keep the most
      // severe status (an error among successes is what we want to surface).
      existing.count += 1;
      if (isErrorStatus(r.status) && !isErrorStatus(existing.status)) {
        existing.status = r.status;
        existing.errorText = r.errorText;
      }
    }
  }
  return graph;
}

function isErrorStatus(status: number | null): boolean {
  return status === null || status >= 400 || status < 0;
}

export class BaselineSelector {
  private readonly netRuns: NetRunsRepository;
  private readonly netRequests: NetRequestsRepository;

  constructor(db: SqliteDatabase) {
    this.netRuns = new NetRunsRepository(db);
    this.netRequests = new NetRequestsRepository(db);
  }

  /**
   * The baseline run for a (test, browser): the pinned baseline if one exists,
   * else the most recent green run. Returns null if there's no green run yet.
   * `excludeRunId` skips a candidate run (so a run never baselines against itself).
   */
  select(testId: string, browser: string, excludeRunId?: string): NetRunRow | null {
    // Only a baseline from the same environment is comparable: identities
    // carry the host, so a staging baseline made every local call "changed"
    // (OpenAI live run). Runs whose environment is unknown stay eligible.
    const env = excludeRunId !== undefined ? this.environmentOf(excludeRunId) : null;
    const runs = this.netRuns
      .listByTest(testId, browser)
      .filter((r) => r.runId !== excludeRunId)
      .filter((r) => {
        if (env === null) return true;
        const other = this.environmentOf(r.runId);
        return other === null || other === env;
      });
    const pinned = runs.find((r) => r.isBaseline);
    if (pinned !== undefined) return pinned;
    return runs.find((r) => r.isGreen) ?? null;
  }

  /**
   * A run's environment: the host its first page (HTML document) came from,
   * else its first request's host; null when it captured nothing.
   */
  private environmentOf(runId: string): string | null {
    const requests = this.netRequests.listByRun(runId);
    const page = requests.find((r) => r.mime !== null && /^text\/html\b/iu.test(r.mime));
    const first = page ?? requests[0];
    if (first === undefined) return null;
    try {
      return new URL(first.urlRaw).host;
    } catch {
      return null;
    }
  }

  /** Build the causal graph for a run by id (or null if the run is unknown). */
  graphFor(runId: string): RunGraph | null {
    if (this.netRuns.findById(runId) === null) return null;
    return buildRunGraph(this.netRequests.listByRun(runId));
  }

  /** Pin a run as the baseline for its (test, browser), clearing any prior pin. */
  pin(runId: string): NetRunRow | null {
    const run = this.netRuns.findById(runId);
    if (run === null) return null;
    this.netRuns.clearBaseline(run.testId, run.browser);
    return this.netRuns.update(runId, { isBaseline: true });
  }

  /** Clear the baseline pin for a (test, browser). */
  clear(testId: string, browser: string): void {
    this.netRuns.clearBaseline(testId, browser);
  }
}
