/**
 * Results attestation: bring `runs` and `test_results` under the
 * tamper-evident audit chain (defect 1).
 *
 * The hash chain only protects `audit_log`; run results live in ordinary,
 * mutable tables. After a run is persisted, and again whenever a step
 * updates its results (classification), we append an audit entry holding a
 * canonical SHA-256 of the run row and of every result row. Verification
 * recomputes those hashes from the tables, so editing a result afterwards is
 * detected (forging the attestation too means rewriting the chain itself —
 * see `AuditLogger.verifyChain`).
 *
 * Runs recorded before attestations existed (v0.5.3 and earlier databases)
 * have no per-result hashes. For those, verification compares the run's
 * status and totals with its `execution.completed` audit entry, so flipped
 * totals are still caught; individual results are reported as not covered.
 */
import type { AuditEntry } from '@qaira/shared';
import type { SqliteDatabase } from '../storage/sqlite.js';
import type { AuditLogger } from './audit-logger.js';
import { canonicalize } from './canonicalize.js';
import { sha256Hex } from './hash.js';

/** `payload.kind` of attestation audit entries. */
export const RESULTS_ATTESTATION_KIND = 'results.attestation';

type ResultHash = { id: string; testName: string; sha256: string };
type RunDigest = { runSha256: string; results: ResultHash[] };

type RunSql = {
  id: string;
  workflow_id: string;
  test_pattern: string | null;
  status: string;
  passed_count: number;
  failed_count: number;
  flaky_count: number;
  skipped_count: number;
  duration_ms: number;
  started_at: string;
  finished_at: string | null;
};

type ResultSql = {
  id: string;
  run_id: string;
  test_name: string;
  test_file: string;
  status: string;
  duration_ms: number;
  error_message: string | null;
  error_stack: string | null;
  classification_json: string | null;
};

function runHash(r: RunSql): string {
  return sha256Hex(
    canonicalize({
      id: r.id,
      workflowId: r.workflow_id,
      testPattern: r.test_pattern,
      status: r.status,
      passedCount: r.passed_count,
      failedCount: r.failed_count,
      flakyCount: r.flaky_count,
      skippedCount: r.skipped_count,
      durationMs: r.duration_ms,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
    }),
  );
}

function resultHash(r: ResultSql): string {
  let classification: unknown = null;
  if (r.classification_json !== null) {
    try {
      classification = JSON.parse(r.classification_json);
    } catch {
      classification = r.classification_json;
    }
  }
  return sha256Hex(
    canonicalize({
      id: r.id,
      runId: r.run_id,
      testName: r.test_name,
      testFile: r.test_file,
      status: r.status,
      durationMs: r.duration_ms,
      errorMessage: r.error_message,
      errorStack: r.error_stack,
      classification,
    }),
  );
}

function readRun(db: SqliteDatabase, runId: string): RunSql | undefined {
  return db.prepare('SELECT * FROM runs WHERE id = ?').get(runId) as RunSql | undefined;
}

function readResults(db: SqliteDatabase, runId: string): ResultSql[] {
  return db
    .prepare('SELECT * FROM test_results WHERE run_id = ? ORDER BY id')
    .all(runId) as ResultSql[];
}

/**
 * Hash a run row and its result rows as they are stored now.
 *
 * @returns `null` when the run does not exist.
 */
export function computeRunDigest(db: SqliteDatabase, runId: string): RunDigest | null {
  const run = readRun(db, runId);
  if (run === undefined) return null;
  return {
    runSha256: runHash(run),
    results: readResults(db, runId).map((r) => ({
      id: r.id,
      testName: r.test_name,
      sha256: resultHash(r),
    })),
  };
}

/**
 * Append an audit entry attesting the run's current results. Call after the
 * run is persisted and after any step that updates its results.
 *
 * @param opts.reason Why the results were (re-)attested, e.g. `classification`.
 */
export function attestRunResults(opts: {
  db: SqliteDatabase;
  auditLogger: AuditLogger;
  workflowId: string;
  runId: string;
  reason: string;
}): void {
  const digest = computeRunDigest(opts.db, opts.runId);
  if (digest === null) return;
  const first =
    latestAttestations(opts.auditLogger.listEntries({ workflowId: opts.workflowId })).get(
      opts.runId,
    ) === undefined;
  opts.auditLogger.append({
    workflowId: opts.workflowId,
    phase: 'EXECUTION',
    skillId: null,
    // The audit-event enum is closed; an attestation is a record about
    // stored artifacts, so it maps onto artifact.created / artifact.updated.
    event: first ? 'artifact.created' : 'artifact.updated',
    payload: {
      kind: RESULTS_ATTESTATION_KIND,
      reason: opts.reason,
      runId: opts.runId,
      runSha256: digest.runSha256,
      results: digest.results,
    },
    actor: 'system',
  });
}

type Attestation = { index: number; runSha256: string; results: ResultHash[] };

function latestAttestations(entries: AuditEntry[]): Map<string, Attestation> {
  const latest = new Map<string, Attestation>();
  entries.forEach((e, index) => {
    const p = e.payload as Record<string, unknown>;
    if (p['kind'] !== RESULTS_ATTESTATION_KIND || typeof p['runId'] !== 'string') return;
    latest.set(p['runId'], {
      index,
      runSha256: String(p['runSha256'] ?? ''),
      results: Array.isArray(p['results']) ? (p['results'] as ResultHash[]) : [],
    });
  });
  return latest;
}

export type ResultsMismatch = {
  runId: string;
  workflowId: string;
  problem:
    | 'run_changed'
    | 'run_deleted'
    | 'result_changed'
    | 'result_deleted'
    | 'result_added'
    | 'attestation_missing'
    | 'run_unrecorded';
  testName?: string;
  detail: string;
};

export type ResultsVerification = {
  valid: boolean;
  /** Finished runs whose results match their latest attestation. */
  attestedRuns: number;
  /** Result rows covered by attestations. */
  attestedResults: number;
  /** Older runs without attestations; only their totals could be checked. */
  legacyRuns: number;
  mismatches: ResultsMismatch[];
};

const TOTAL_FIELDS = [
  ['status', 'status'],
  ['passedCount', 'passed_count'],
  ['failedCount', 'failed_count'],
  ['flakyCount', 'flaky_count'],
  ['skippedCount', 'skipped_count'],
] as const;

/**
 * Recompute every finished run's hashes and compare them with the audit log.
 *
 * @param db Workflow database.
 * @param auditLogger Source of attestation and `execution.completed` entries.
 */
export function verifyRunResults(
  db: SqliteDatabase,
  auditLogger: AuditLogger,
): ResultsVerification {
  const entries = auditLogger.listEntries();
  const attested = latestAttestations(entries);
  const firstAttestationIndex = Math.min(...[...attested.values()].map((a) => a.index), Infinity);
  const completed = new Map<string, { index: number; payload: Record<string, unknown> }>();
  entries.forEach((e, index) => {
    const p = e.payload as Record<string, unknown>;
    if (e.event === 'execution.completed' && typeof p['runId'] === 'string') {
      completed.set(p['runId'], { index, payload: p });
    }
  });

  const out: ResultsVerification = {
    valid: true,
    attestedRuns: 0,
    attestedResults: 0,
    legacyRuns: 0,
    mismatches: [],
  };
  const flag = (m: ResultsMismatch): void => {
    out.valid = false;
    out.mismatches.push(m);
  };

  const runs = db
    .prepare(`SELECT * FROM runs WHERE status != 'running' ORDER BY started_at, id`)
    .all() as RunSql[];
  const seen = new Set<string>();
  for (const run of runs) {
    seen.add(run.id);
    const base = { runId: run.id, workflowId: run.workflow_id };
    const attestation = attested.get(run.id);
    if (attestation === undefined) {
      const record = completed.get(run.id);
      if (record === undefined) {
        flag({
          ...base,
          problem: 'run_unrecorded',
          detail: 'run has no execution record in the audit log',
        });
        continue;
      }
      if (record.index > firstAttestationIndex) {
        flag({
          ...base,
          problem: 'attestation_missing',
          detail: 'run was recorded after results attestation began but was never attested',
        });
        continue;
      }
      const changed = TOTAL_FIELDS.filter(
        ([key, col]) => record.payload[key] !== undefined && record.payload[key] !== run[col],
      ).map(([key, col]) => `${key} ${String(record.payload[key])} → ${String(run[col])}`);
      if (changed.length > 0) {
        flag({
          ...base,
          problem: 'run_changed',
          detail: `run totals differ from the audit log: ${changed.join(', ')}`,
        });
        continue;
      }
      out.legacyRuns++;
      continue;
    }

    let runOk = true;
    if (runHash(run) !== attestation.runSha256) {
      runOk = false;
      flag({
        ...base,
        problem: 'run_changed',
        detail: 'run status or totals changed after they were recorded',
      });
    }
    const rows = new Map(readResults(db, run.id).map((r) => [r.id, r]));
    for (const a of attestation.results) {
      const row = rows.get(a.id);
      if (row === undefined) {
        runOk = false;
        flag({
          ...base,
          problem: 'result_deleted',
          testName: a.testName,
          detail: 'result was deleted after it was recorded',
        });
      } else if (resultHash(row) !== a.sha256) {
        runOk = false;
        flag({
          ...base,
          problem: 'result_changed',
          testName: row.test_name,
          detail: 'result changed after it was recorded',
        });
      }
      rows.delete(a.id);
    }
    for (const extra of rows.values()) {
      runOk = false;
      flag({
        ...base,
        problem: 'result_added',
        testName: extra.test_name,
        detail: 'result was added after the run was recorded',
      });
    }
    if (runOk) {
      out.attestedRuns++;
      out.attestedResults += attestation.results.length;
    }
  }

  for (const [runId] of attested) {
    if (seen.has(runId)) continue;
    const stillRunning = readRun(db, runId);
    if (stillRunning !== undefined) continue;
    const wf = entries.find((e) => (e.payload as Record<string, unknown>)['runId'] === runId);
    flag({
      runId,
      workflowId: wf?.workflowId ?? '(unknown)',
      problem: 'run_deleted',
      detail: 'run was deleted after it was recorded',
    });
  }

  return out;
}
