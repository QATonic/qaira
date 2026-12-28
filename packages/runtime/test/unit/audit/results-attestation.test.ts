/**
 * Defect 1: run results are covered by the tamper-evident history.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import { attestRunResults, verifyRunResults } from '../../../src/audit/results-attestation.js';
import { Storage } from '../../../src/storage/db.js';
import { RunsRepository } from '../../../src/storage/repositories/runs.js';
import { TestResultsRepository } from '../../../src/storage/repositories/test-results.js';

let storage: Storage;
let audit: AuditLogger;
let workflowId: string;

beforeEach(() => {
  storage = Storage.open(':memory:');
  audit = new AuditLogger(storage.db);
  workflowId = ulid();
  storage.db
    .prepare(
      `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'run', '{}', 'completed', 'LITE', 'succeeded', ?, ?)`,
    )
    .run(workflowId, '2026-10-15T00:00:00Z', '2026-10-15T00:00:01Z');
});

afterEach(() => {
  storage.close();
});

/**
 * Persist a finished run the way the Playwright adapter does: run row,
 * result rows, then the `execution.completed` audit entry.
 */
function recordRun(opts: { attest: boolean }): { runId: string; ids: Record<string, string> } {
  const runId = ulid();
  new RunsRepository(storage.db).create({
    id: runId,
    workflowId,
    testPattern: null,
    status: 'failed',
    passedCount: 2,
    failedCount: 2,
    flakyCount: 0,
    skippedCount: 0,
    durationMs: 1000,
    artifactsPath: '/tmp/run',
    startedAt: '2026-10-15T00:00:00Z',
    finishedAt: '2026-10-15T00:00:01Z',
  });
  const results = new TestResultsRepository(storage.db);
  const ids: Record<string, string> = {};
  for (const [name, status] of [
    ['auth.spec.ts > valid login reaches dashboard', 'passed'],
    ['auth.spec.ts > invalid login shows error', 'passed'],
    ['auth.spec.ts > dashboard shows greeting', 'failed'],
    ['auth.spec.ts > login button submits credentials', 'failed'],
  ] as const) {
    const id = ulid();
    ids[name] = id;
    results.create({
      id,
      runId,
      testName: name,
      testFile: 'auth.spec.ts',
      status,
      durationMs: 100,
      errorMessage: status === 'failed' ? 'boom' : null,
      errorStack: null,
      classification: null,
    });
  }
  audit.append({
    workflowId,
    phase: 'EXECUTION',
    skillId: 'execute.playwright',
    event: 'execution.completed',
    payload: {
      runId,
      status: 'failed',
      passedCount: 2,
      failedCount: 2,
      flakyCount: 0,
      skippedCount: 0,
      durationMs: 1000,
    },
    actor: 'system',
  });
  if (opts.attest) {
    attestRunResults({
      db: storage.db,
      auditLogger: audit,
      workflowId,
      runId,
      reason: 'execution.completed',
    });
  }
  return { runId, ids };
}

describe('results attestation', () => {
  it('verifies an untouched run clean', () => {
    recordRun({ attest: true });
    const v = verifyRunResults(storage.db, audit);
    expect(v.valid).toBe(true);
    expect(v.attestedRuns).toBe(1);
    expect(v.mismatches).toEqual([]);
  });

  it('never stores result contents in the audit log, only hashes', () => {
    recordRun({ attest: true });
    const payloads = audit.listEntries().map((e) => JSON.stringify(e.payload));
    expect(payloads.some((p) => p.includes('results.attestation'))).toBe(true);
    expect(payloads.some((p) => p.includes('boom'))).toBe(false);
  });

  it('names the test when one result is flipped from failed to passed', () => {
    const { runId } = recordRun({ attest: true });
    storage.db
      .prepare(
        `UPDATE test_results SET status = 'passed', error_message = NULL WHERE test_name = ?`,
      )
      .run('auth.spec.ts > dashboard shows greeting');
    const v = verifyRunResults(storage.db, audit);
    expect(v.valid).toBe(false);
    expect(v.mismatches).toEqual([
      expect.objectContaining({
        runId,
        problem: 'result_changed',
        testName: 'auth.spec.ts > dashboard shows greeting',
      }),
    ]);
  });

  it('detects a changed classification, and accepts it once legitimately re-attested', () => {
    const { runId, ids } = recordRun({ attest: true });
    const id = ids['auth.spec.ts > dashboard shows greeting']!;
    new TestResultsRepository(storage.db).setClassification(id, { category: 'flaky' });
    expect(verifyRunResults(storage.db, audit).mismatches).toEqual([
      expect.objectContaining({ problem: 'result_changed' }),
    ]);
    attestRunResults({
      db: storage.db,
      auditLogger: audit,
      workflowId,
      runId,
      reason: 'classification',
    });
    expect(verifyRunResults(storage.db, audit).valid).toBe(true);
  });

  it('detects changed run totals, deleted results, and inserted results', () => {
    const { runId, ids } = recordRun({ attest: true });
    storage.db
      .prepare(`UPDATE runs SET status = 'passed', passed_count = 4, failed_count = 0 WHERE id = ?`)
      .run(runId);
    storage.db
      .prepare(`DELETE FROM test_results WHERE id = ?`)
      .run(ids['auth.spec.ts > login button submits credentials']);
    new TestResultsRepository(storage.db).create({
      id: ulid(),
      runId,
      testName: 'auth.spec.ts > forged',
      testFile: 'auth.spec.ts',
      status: 'passed',
      durationMs: 1,
      errorMessage: null,
      errorStack: null,
      classification: null,
    });
    const problems = verifyRunResults(storage.db, audit).mismatches.map(
      (m) => `${m.problem}:${m.testName ?? ''}`,
    );
    expect(problems).toEqual(
      expect.arrayContaining([
        'run_changed:',
        'result_deleted:auth.spec.ts > login button submits credentials',
        'result_added:auth.spec.ts > forged',
      ]),
    );
  });
});

describe('older databases without attestations', () => {
  it('report legacy runs as not individually covered, and still verify clean', () => {
    recordRun({ attest: false });
    const v = verifyRunResults(storage.db, audit);
    expect(v.valid).toBe(true);
    expect(v.legacyRuns).toBe(1);
    expect(v.attestedRuns).toBe(0);
  });

  it('still catch flipped run totals by comparing with the execution.completed entry', () => {
    const { runId } = recordRun({ attest: false });
    storage.db
      .prepare(`UPDATE runs SET status = 'passed', passed_count = 4, failed_count = 0 WHERE id = ?`)
      .run(runId);
    const v = verifyRunResults(storage.db, audit);
    expect(v.valid).toBe(false);
    expect(v.mismatches).toEqual([expect.objectContaining({ runId, problem: 'run_changed' })]);
  });

  it('treat a run recorded after attestations began, but never attested, as tampering', () => {
    recordRun({ attest: true });
    const { runId } = recordRun({ attest: false });
    const v = verifyRunResults(storage.db, audit);
    expect(v.valid).toBe(false);
    expect(v.mismatches).toEqual([
      expect.objectContaining({ runId, problem: 'attestation_missing' }),
    ]);
  });

  it('treat a finished run with no audit record at all as tampering', () => {
    recordRun({ attest: true });
    const runId = ulid();
    new RunsRepository(storage.db).create({
      id: runId,
      workflowId,
      testPattern: null,
      status: 'passed',
      passedCount: 9,
      failedCount: 0,
      flakyCount: 0,
      skippedCount: 0,
      durationMs: 1,
      artifactsPath: null,
      startedAt: '2026-10-15T00:00:00Z',
      finishedAt: '2026-10-15T00:00:01Z',
    });
    expect(verifyRunResults(storage.db, audit).mismatches).toEqual([
      expect.objectContaining({ runId, problem: 'run_unrecorded' }),
    ]);
  });
});
