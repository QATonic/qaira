import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { ulid, type NetRunRow, type NetRequestRow } from '@qaira/shared';
import { Storage } from '../../../src/storage/db.js';
import { WorkflowsRepository } from '../../../src/storage/repositories/workflows.js';
import { NetRunsRepository } from '../../../src/storage/repositories/net-runs.js';
import { NetRequestsRepository } from '../../../src/storage/repositories/net-requests.js';
import { NetBodiesRepository } from '../../../src/storage/repositories/net-bodies.js';

let s: Storage;
let workflowId: string;

beforeEach(() => {
  s = Storage.open(':memory:');
  workflowId = ulid();
  new WorkflowsRepository(s.db).create({
    id: workflowId,
    command: 'run',
    args: {},
    state: 'running',
    mode: 'LITE',
    status: 'running',
    blockedReason: null,
    cost: { tokens: 0, usdCents: 0 },
    createdAt: '2026-06-14T00:00:00Z',
    updatedAt: '2026-06-14T00:00:00Z',
    finishedAt: null,
  });
});
afterEach(() => s.close());

function runRow(over: Partial<NetRunRow> = {}): NetRunRow {
  return {
    runId: ulid(),
    workflowId,
    testId: 'tests/cart.spec.ts::adds item',
    browser: 'chromium',
    tier: 'A',
    captureLevel: 'summary',
    startedAt: '2026-06-14T00:00:00Z',
    isGreen: true,
    isBaseline: false,
    ...over,
  };
}

function reqRow(runId: string, over: Partial<NetRequestRow> = {}): NetRequestRow {
  return {
    id: ulid(),
    runId,
    stepId: null,
    attribution: 'temporal',
    targetType: 'page',
    method: 'GET',
    urlRaw: 'https://api.test/cart',
    urlTemplate: '/cart',
    gqlOperation: null,
    identityKey: 'GET|api.test|/cart',
    status: 200,
    errorText: null,
    mime: 'application/json',
    reqHash: null,
    respHash: null,
    shapeHash: null,
    reqBodyRef: null,
    respBodyRef: null,
    bodyStatus: 'stored',
    redirectsJson: null,
    timingsJson: null,
    initiatorJson: null,
    wallStart: '2026-06-14T00:00:00Z',
    ...over,
  };
}

describe('NetRunsRepository', () => {
  it('round-trips a run with boolean flags ↔ integer columns', () => {
    const repo = new NetRunsRepository(s.db);
    const created = repo.create(runRow({ isGreen: true, isBaseline: false }));
    const found = repo.findById(created.runId);
    expect(found).toEqual(created);
    expect(found!.isGreen).toBe(true);
  });

  it('lists by workflow and by (test, browser)', () => {
    const repo = new NetRunsRepository(s.db);
    repo.create(runRow());
    repo.create(runRow({ browser: 'firefox', tier: 'B' }));
    expect(repo.listByWorkflow(workflowId)).toHaveLength(2);
    expect(repo.listByTest('tests/cart.spec.ts::adds item', 'firefox')).toHaveLength(1);
  });

  it('pins and clears a baseline per (test, browser)', () => {
    const repo = new NetRunsRepository(s.db);
    const r = repo.create(runRow());
    repo.update(r.runId, { isBaseline: true });
    expect(repo.findById(r.runId)!.isBaseline).toBe(true);
    repo.clearBaseline('tests/cart.spec.ts::adds item', 'chromium');
    expect(repo.findById(r.runId)!.isBaseline).toBe(false);
  });
});

describe('NetRequestsRepository', () => {
  it('bulk-inserts and lists by run, sorted by wall_start', () => {
    const runs = new NetRunsRepository(s.db);
    const reqs = new NetRequestsRepository(s.db);
    const run = runs.create(runRow());
    reqs.createMany([
      reqRow(run.runId, { wallStart: '2026-06-14T00:00:02Z', urlRaw: 'https://api.test/b' }),
      reqRow(run.runId, { wallStart: '2026-06-14T00:00:01Z', urlRaw: 'https://api.test/a' }),
    ]);
    const list = reqs.listByRun(run.runId);
    expect(list.map((r) => r.urlRaw)).toEqual(['https://api.test/a', 'https://api.test/b']);
  });

  it('filters by step including the NULL (background) bucket', () => {
    const runs = new NetRunsRepository(s.db);
    const reqs = new NetRequestsRepository(s.db);
    const run = runs.create(runRow());
    reqs.create(reqRow(run.runId, { stepId: 's1' }));
    reqs.create(reqRow(run.runId, { stepId: null }));
    expect(reqs.listByRunStep(run.runId, 's1')).toHaveLength(1);
    expect(reqs.listByRunStep(run.runId, null)).toHaveLength(1);
  });
});

describe('NetBodiesRepository', () => {
  it('stores, compresses, dedupes by hash and round-trips', () => {
    const repo = new NetBodiesRepository(s.db);
    const body = Buffer.from('{"items":[1,2,3]}');
    const h1 = repo.putBody(body);
    const h2 = repo.putBody(Buffer.from('{"items":[1,2,3]}')); // identical → same hash, one row
    expect(h1).toBe(h2);
    expect(repo.getBody(h1)!.toString('utf-8')).toBe('{"items":[1,2,3]}');
    expect(repo.has(h1)).toBe(true);
  });

  it('gc removes bodies no longer referenced by any request', () => {
    const runs = new NetRunsRepository(s.db);
    const reqs = new NetRequestsRepository(s.db);
    const bodies = new NetBodiesRepository(s.db);
    const run = runs.create(runRow());
    const usedHash = bodies.putBody(Buffer.from('used'));
    bodies.putBody(Buffer.from('orphan'));
    reqs.create(reqRow(run.runId, { respBodyRef: usedHash }));
    expect(bodies.gcOrphans()).toBe(1); // only the orphan
    expect(bodies.has(usedHash)).toBe(true);
  });
});
