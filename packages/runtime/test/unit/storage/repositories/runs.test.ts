import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type RunRow, ulid } from '@qaira/shared';
import { Storage } from '../../../../src/storage/db.js';
import { RunsRepository } from '../../../../src/storage/repositories/runs.js';
import { WorkflowsRepository } from '../../../../src/storage/repositories/workflows.js';

let s: Storage;
let workflows: WorkflowsRepository;
let repo: RunsRepository;
let workflowId: string;

beforeEach(() => {
  s = Storage.open(':memory:');
  workflows = new WorkflowsRepository(s.db);
  repo = new RunsRepository(s.db);
  workflowId = ulid();
  workflows.create({
    id: workflowId,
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
});

afterEach(() => {
  s.close();
});

function makeRun(overrides: Partial<RunRow> = {}): RunRow {
  return {
    id: ulid(),
    workflowId,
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
    ...overrides,
  };
}

describe('RunsRepository', () => {
  it('create + findById round-trip', () => {
    const r = makeRun();
    repo.create(r);
    expect(repo.findById(r.id)).toEqual(r);
  });

  it('listByWorkflow returns runs in started_at DESC order', () => {
    repo.create(makeRun({ startedAt: '2026-05-02T01:00:00Z' }));
    repo.create(makeRun({ startedAt: '2026-05-02T03:00:00Z' }));
    repo.create(makeRun({ startedAt: '2026-05-02T02:00:00Z' }));
    const list = repo.listByWorkflow(workflowId);
    expect(list).toHaveLength(3);
    expect(list[0]!.startedAt).toBe('2026-05-02T03:00:00Z');
    expect(list[2]!.startedAt).toBe('2026-05-02T01:00:00Z');
  });

  it('update mutates final counts', () => {
    const r = repo.create(makeRun());
    const updated = repo.update(r.id, {
      status: 'mixed',
      passedCount: 3,
      failedCount: 1,
      durationMs: 4500,
      finishedAt: '2026-05-02T00:01:00Z',
    });
    expect(updated?.status).toBe('mixed');
    expect(updated?.passedCount).toBe(3);
    expect(updated?.failedCount).toBe(1);
  });

  it('update with empty patch returns current row unchanged', () => {
    const r = repo.create(makeRun({ status: 'passed' }));
    const noop = repo.update(r.id, {});
    expect(noop?.status).toBe('passed');
  });

  it('rejects negative counts via Zod', () => {
    expect(() => repo.create(makeRun({ passedCount: -1 }))).toThrow();
  });
});
