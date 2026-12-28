import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type TestResultRow, ulid } from '@qaira/shared';
import { Storage } from '../../../../src/storage/db.js';
import { RunsRepository } from '../../../../src/storage/repositories/runs.js';
import { TestResultsRepository } from '../../../../src/storage/repositories/test-results.js';
import { WorkflowsRepository } from '../../../../src/storage/repositories/workflows.js';

let s: Storage;
let repo: TestResultsRepository;
let runId: string;
let wfId: string;

beforeEach(() => {
  s = Storage.open(':memory:');
  const workflows = new WorkflowsRepository(s.db);
  const runs = new RunsRepository(s.db);
  repo = new TestResultsRepository(s.db);

  wfId = ulid();
  workflows.create({
    id: wfId,
    command: 'run',
    args: {},
    state: 'running',
    mode: 'LITE',
    status: 'running',
    blockedReason: null,
    cost: { tokens: 0, usdCents: 0 },
    createdAt: '2026-05-02T00:00:00Z',
    updatedAt: '2026-05-02T00:00:00Z',
    finishedAt: null,
  });

  runId = ulid();
  runs.create({
    id: runId,
    workflowId: wfId,
    testPattern: null,
    status: 'running',
    passedCount: 0,
    failedCount: 0,
    flakyCount: 0,
    skippedCount: 0,
    durationMs: 0,
    artifactsPath: null,
    startedAt: '2026-05-02T00:00:00Z',
    finishedAt: null,
  });
});

afterEach(() => {
  s.close();
});

function makeTestResult(overrides: Partial<TestResultRow> = {}): TestResultRow {
  return {
    id: ulid(),
    runId,
    testName: 'logs in',
    testFile: 'tests/auth/login.spec.ts',
    status: 'passed',
    durationMs: 100,
    errorMessage: null,
    errorStack: null,
    classification: null,
    ...overrides,
  };
}

describe('TestResultsRepository', () => {
  it('create + findById round-trip', () => {
    const t = makeTestResult();
    repo.create(t);
    expect(repo.findById(t.id)).toEqual(t);
  });

  it('listByRun filters by status', () => {
    repo.create(makeTestResult({ status: 'passed' }));
    repo.create(makeTestResult({ status: 'failed', errorMessage: 'nope' }));
    repo.create(makeTestResult({ status: 'failed', errorMessage: 'also nope' }));
    expect(repo.listByRun(runId)).toHaveLength(3);
    expect(repo.listByRun(runId, 'failed')).toHaveLength(2);
    expect(repo.listByRun(runId, 'passed')).toHaveLength(1);
  });

  it('setClassification stores and retrieves an arbitrary JSON payload', () => {
    const t = repo.create(makeTestResult({ status: 'failed', errorMessage: 'x' }));
    const cls = { category: 'real_failure', confidence: 0.9, signals: ['stack'] };
    const updated = repo.setClassification(t.id, cls);
    expect(updated?.classification).toEqual(cls);
  });

  it('round-trips a stored error message', () => {
    const t = repo.create(makeTestResult({ status: 'failed', errorMessage: 'assertion failed' }));
    expect(repo.findById(t.id)?.errorMessage).toBe('assertion failed');
  });

  it('round-trips a stored error stack', () => {
    const t = repo.create(
      makeTestResult({ status: 'failed', errorMessage: 'boom', errorStack: 'at foo (a.ts:1)' }),
    );
    expect(repo.findById(t.id)?.errorStack).toBe('at foo (a.ts:1)');
  });

  it('historyForTestName returns prior runs of a test, newest first, excluding the current run', () => {
    const runs = new RunsRepository(s.db);
    // Two EARLIER runs of the same test_name at distinct started_at.
    const mkRun = (id: string, startedAt: string): void =>
      runs.create({
        id,
        workflowId: wfId,
        testPattern: null,
        status: 'failed',
        passedCount: 0,
        failedCount: 1,
        flakyCount: 0,
        skippedCount: 0,
        durationMs: 1,
        artifactsPath: null,
        startedAt,
        finishedAt: null,
      });
    const runOld = ulid();
    const runNew = ulid();
    mkRun(runOld, '2026-05-01T00:00:00Z');
    mkRun(runNew, '2026-05-01T12:00:00Z');
    repo.create(makeTestResult({ runId: runOld, status: 'failed' }));
    repo.create(makeTestResult({ runId: runNew, status: 'passed' }));
    // Plus a result in the CURRENT run (must be excluded).
    repo.create(makeTestResult({ runId, status: 'failed' }));

    const history = repo.historyForTestName('logs in', { excludeRunId: runId });
    expect(history.map((h) => h.runId)).toEqual([runNew, runOld]); // newest first
    expect(history.map((h) => h.status)).toEqual(['passed', 'failed']); // flaky signal
    expect(history.some((h) => h.runId === runId)).toBe(false); // current excluded
  });

  it('mostRecentFailedForFileScenario matches a failed row by embedded scenario id', () => {
    repo.create(
      makeTestResult({ testName: 'S1: logs in', testFile: 'tests/a.spec.ts', status: 'failed' }),
    );
    repo.create(
      makeTestResult({ testName: 'S2: logs out', testFile: 'tests/a.spec.ts', status: 'failed' }),
    );
    const hit = repo.mostRecentFailedForFileScenario('tests/a.spec.ts', 'S2');
    expect(hit?.testName).toBe('S2: logs out');
    // A scenario id with no matching failed row → null (not the wrong one).
    expect(repo.mostRecentFailedForFileScenario('tests/a.spec.ts', 'S9')).toBeNull();
  });
});

// Live test: a test failing on the bug-seeded site looked "flaky" because it
// had passed on the clean site; history now stays within one environment.
describe('TestResultsRepository.historyForTestName — same environment only', () => {
  function runAgainst(baseUrl: string | undefined, status: TestResultRow['status']): void {
    const wf = ulid();
    new WorkflowsRepository(s.db).create({
      id: wf,
      command: 'run',
      args: baseUrl === undefined ? {} : { baseUrl },
      state: 'completed',
      mode: 'LITE',
      status: 'succeeded',
      blockedReason: null,
      cost: { tokens: 0, usdCents: 0 },
      createdAt: '2026-05-01T00:00:00Z',
      updatedAt: '2026-05-01T00:00:00Z',
      finishedAt: null,
    });
    const run = ulid();
    new RunsRepository(s.db).create({
      id: run,
      workflowId: wf,
      testPattern: null,
      status: 'passed',
      passedCount: 0,
      failedCount: 0,
      flakyCount: 0,
      skippedCount: 0,
      durationMs: 0,
      artifactsPath: null,
      startedAt: '2026-05-01T00:00:00Z',
      finishedAt: null,
    });
    repo.create(makeTestResult({ runId: run, status }));
  }

  it('ignores runs against another base URL, keeps unknown ones', () => {
    runAgainst('https://clean.example', 'passed');
    runAgainst('https://with-bugs.example', 'failed');
    runAgainst(undefined, 'passed');
    const statuses = repo
      .historyForTestName('logs in', { baseUrl: 'https://with-bugs.example' })
      .map((h) => h.status)
      .sort();
    expect(statuses).toEqual(['failed', 'passed']);
    expect(repo.historyForTestName('logs in')).toHaveLength(3);
  });
});
