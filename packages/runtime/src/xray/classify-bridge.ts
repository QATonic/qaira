import type { SqliteDatabase } from '../storage/sqlite.js';
import { NetRunsRepository } from '../storage/repositories/net-runs.js';
import { NetRequestsRepository } from '../storage/repositories/net-requests.js';
import { NetVolatilityRepository } from '../storage/repositories/net-volatility.js';
import { BaselineSelector, buildRunGraph } from './baseline.js';
import { diffGraphs, summarizeForClassifier } from './diff-engine.js';
import { testIdFor } from './step-windows.js';

// Bridge between xray capture and the failure classifier. Given a finished
// workflow + a failed test, find that test's most recent net_run FOR THIS
// workflow, diff it against the baseline, and produce the compact summary the
// `classify.result` skill consumes. Lazy-loaded by the classifying handler so
// xray never enters the cold path.

export interface NetworkDiffSummary {
  summary: string;
  hasFailSignal: boolean;
}

/**
 * The xray key for a run row: `<basename>::<describe › … › title>`, the form
 * the capture session stores (step-windows.ts). The adapter names a test
 * `<file> > <describe> > … > <title>`, so the leading file segment is dropped
 * and the rest joined with ` › ` (live test H7).
 */
export function xrayTestKey(testFile: string, testName: string): string {
  const basename = (p: string): string => p.split(/[\\/]/).pop() ?? p;
  const base = basename(testFile);
  const parts = testName.split(' > ');
  if (parts.length > 1 && (parts[0] === testFile || basename(parts[0]!) === base)) {
    parts.shift();
  }
  return testIdFor(base, parts.join(' › '));
}

/**
 * Build the network-diff summary for one failed test in a workflow, or null if
 * there's no capture for it (xray off, or no baseline yet). `uiPassed` reflects
 * whether the test's UI assertions passed — when false (a real test failure),
 * the diff still surfaces backend divergences that may explain it.
 */
export function networkDiffForTest(
  db: SqliteDatabase,
  workflowId: string,
  testFile: string,
  testName: string,
  uiPassed: boolean,
): NetworkDiffSummary | null {
  const netRuns = new NetRunsRepository(db);
  const netRequests = new NetRequestsRepository(db);
  const volatility = new NetVolatilityRepository(db);
  const baselines = new BaselineSelector(db);

  const key = xrayTestKey(testFile, testName);
  const base = key.slice(0, key.indexOf('::'));
  const title = key.slice(key.indexOf('::') + 2);
  const candidates = [
    key,
    testIdFor(testFile, testName), // exact, in case conventions already align
    testIdFor(base, testName),
  ];

  const runsForWorkflow = netRuns.listByWorkflow(workflowId);
  const runRow =
    runsForWorkflow.find((r) => candidates.includes(r.testId)) ??
    // Last resort: match on the bare title alone (suffix).
    runsForWorkflow.find((r) => r.testId.endsWith(`::${title}`));
  if (runRow === undefined) return null;

  const baseline = baselines.select(runRow.testId, runRow.browser, runRow.runId);
  if (baseline === null) return null; // no green baseline to diff against yet

  const runGraph = buildRunGraph(netRequests.listByRun(runRow.runId));
  const baseGraph = buildRunGraph(netRequests.listByRun(baseline.runId));
  const result = diffGraphs(runGraph, baseGraph, {
    volatility: volatility.listByTest(runRow.testId),
    uiPassed,
  });
  if (result.divergences.length === 0) return null;

  return {
    summary: summarizeForClassifier(result),
    hasFailSignal: result.hasFailSignal,
  };
}
