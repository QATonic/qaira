import { NetVolatilityRow } from '@qaira/shared';
import type { RunGraph } from './baseline.js';
import { NetRunsRepository } from '../storage/repositories/net-runs.js';
import { NetRequestsRepository } from '../storage/repositories/net-requests.js';
import { NetVolatilityRepository } from '../storage/repositories/net-volatility.js';
import { buildRunGraph } from './baseline.js';
import type { SqliteDatabase } from '../storage/sqlite.js';

// Learned volatility (spec §5.2) — the differentiator that turns the baseline
// from "exact replay" into a "stable contract". After two GREEN runs of a test:
//
//   - value volatility: an identity whose response value differs between the two
//     green runs (same response SHAPE) is value-volatile → thereafter diffed by
//     shape only, never VALUE_CHANGED.
//   - presence instability: an identity present in one green run but not the
//     other (typically pollers/analytics) is presence-unstable → excluded from
//     NEW_CALL / MISSING_CALL.
//
// Stored per (test_id, identity_key) in net_volatility. The diff engine reads it.
// `json_path` is '' here (identity-level); finer per-field volatility is a v0.5
// refinement — at the HAR/canonical-hash granularity we learn per identity.

/** Compare two green run graphs and return the volatility rows to persist. */
export function learnVolatility(
  testId: string,
  graphA: RunGraph,
  graphB: RunGraph,
  learnedAt: string,
): NetVolatilityRow[] {
  const out: NetVolatilityRow[] = [];

  // Value volatility: identities in BOTH runs whose value (respHash) differs but
  // whose shape (shapeHash) is identical.
  for (const [key, a] of graphA) {
    const b = graphB.get(key);
    if (b === undefined) continue;
    const sameShape = a.shapeHash !== null && b.shapeHash !== null && a.shapeHash === b.shapeHash;
    const valueDiffers = a.respHash !== null && b.respHash !== null && a.respHash !== b.respHash;
    if (sameShape && valueDiffers) {
      out.push(
        NetVolatilityRow.parse({
          testId,
          identityKey: key,
          jsonPath: '',
          kind: 'value',
          learnedAt,
        }),
      );
    }
  }

  // Presence instability: identities in exactly one of the two green runs.
  const onlyInOne = (from: RunGraph, other: RunGraph): void => {
    for (const key of from.keys()) {
      if (!other.has(key)) {
        out.push(
          NetVolatilityRow.parse({
            testId,
            identityKey: key,
            jsonPath: '',
            kind: 'presence',
            learnedAt,
          }),
        );
      }
    }
  };
  onlyInOne(graphA, graphB);
  onlyInOne(graphB, graphA);

  // Dedupe (a presence row could be emitted from both directions only if the key
  // were in neither, which can't happen — but value+presence for one key can't
  // co-occur since value requires both runs). Keep distinct (key, kind).
  const seen = new Set<string>();
  return out.filter((r) => {
    const k = `${r.identityKey}|${r.kind}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * Service that learns volatility from the two most recent GREEN runs of a test
 * and persists it. Called after a green capture so the contract tightens over
 * time. Idempotent — re-learning upserts the same rows.
 */
export class VolatilityLearner {
  private readonly netRuns: NetRunsRepository;
  private readonly netRequests: NetRequestsRepository;
  private readonly volatility: NetVolatilityRepository;

  constructor(db: SqliteDatabase) {
    this.netRuns = new NetRunsRepository(db);
    this.netRequests = new NetRequestsRepository(db);
    this.volatility = new NetVolatilityRepository(db);
  }

  /**
   * Learn from the two most recent green runs of (test, browser). No-op (returns
   * 0) until at least two green runs exist. Returns the number of rows learned.
   */
  learnForTest(testId: string, browser: string, learnedAt: string): number {
    const green = this.netRuns.listByTest(testId, browser).filter((r) => r.isGreen);
    if (green.length < 2) return 0;
    const [newest, prev] = green; // listByTest is newest-first
    const graphA = buildRunGraph(this.netRequests.listByRun(newest!.runId));
    const graphB = buildRunGraph(this.netRequests.listByRun(prev!.runId));
    const rows = learnVolatility(testId, graphA, graphB, learnedAt);
    for (const row of rows) this.volatility.mark(row);
    return rows.length;
  }
}
