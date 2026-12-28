import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { ulid, type NetRunRow, type NetRequestRow } from '@qaira/shared';
import { Storage } from '../../../src/storage/db.js';
import { WorkflowsRepository } from '../../../src/storage/repositories/workflows.js';
import { NetRunsRepository } from '../../../src/storage/repositories/net-runs.js';
import { NetRequestsRepository } from '../../../src/storage/repositories/net-requests.js';
import { networkDiffForTest } from '../../../src/xray/classify-bridge.js';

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

const TEST_ID = 'cart.spec.ts::adds item';

function mkRun(over: Partial<NetRunRow> = {}): NetRunRow {
  return {
    runId: ulid(),
    workflowId,
    testId: TEST_ID,
    browser: 'chromium',
    tier: 'A',
    captureLevel: 'summary',
    startedAt: new Date(Date.parse('2026-06-14T00:00:00Z') + Math.random() * 1000).toISOString(),
    isGreen: true,
    isBaseline: false,
    ...over,
  };
}

function mkReq(runId: string, over: Partial<NetRequestRow> = {}): NetRequestRow {
  return {
    id: ulid(),
    runId,
    stepId: 's1',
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
    respHash: 'v1',
    shapeHash: 'shape1',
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

describe('networkDiffForTest', () => {
  it('returns null when there is no baseline (only one run)', () => {
    const runs = new NetRunsRepository(s.db);
    const reqs = new NetRequestsRepository(s.db);
    const run = runs.create(mkRun({ isGreen: false }));
    reqs.create(mkReq(run.runId, { status: 500 }));
    expect(
      networkDiffForTest(s.db, workflowId, 'tests/cart.spec.ts', 'adds item', false),
    ).toBeNull();
  });

  it('builds a fail-signal summary when the latest run 500s vs a green baseline', () => {
    const runs = new NetRunsRepository(s.db);
    const reqs = new NetRequestsRepository(s.db);
    // Baseline: an earlier green run with a healthy 200.
    const baseline = runs.create(mkRun({ isGreen: true, startedAt: '2026-06-14T00:00:01Z' }));
    reqs.create(mkReq(baseline.runId, { status: 200 }));
    // Latest run (this workflow): the same call now 500s.
    const latest = runs.create(mkRun({ isGreen: false, startedAt: '2026-06-14T00:00:09Z' }));
    reqs.create(mkReq(latest.runId, { status: 500 }));

    const diff = networkDiffForTest(s.db, workflowId, 'tests/cart.spec.ts', 'adds item', false);
    expect(diff).not.toBeNull();
    expect(diff!.hasFailSignal).toBe(true);
    expect(diff!.summary).toContain('ERROR_RESPONSE');
  });

  it('returns null when the latest run matches the baseline (no divergence)', () => {
    const runs = new NetRunsRepository(s.db);
    const reqs = new NetRequestsRepository(s.db);
    const baseline = runs.create(mkRun({ isGreen: true, startedAt: '2026-06-14T00:00:01Z' }));
    reqs.create(mkReq(baseline.runId, { status: 200 }));
    const latest = runs.create(mkRun({ isGreen: true, startedAt: '2026-06-14T00:00:09Z' }));
    reqs.create(mkReq(latest.runId, { status: 200 }));
    expect(
      networkDiffForTest(s.db, workflowId, 'tests/cart.spec.ts', 'adds item', true),
    ).toBeNull();
  });

  it('resolves the test when testName is the adapter\'s "<file> > <title>" form', () => {
    const runs = new NetRunsRepository(s.db);
    const reqs = new NetRequestsRepository(s.db);
    const baseline = runs.create(mkRun({ isGreen: true, startedAt: '2026-06-14T00:00:01Z' }));
    reqs.create(mkReq(baseline.runId, { status: 200 }));
    const latest = runs.create(mkRun({ isGreen: false, startedAt: '2026-06-14T00:00:09Z' }));
    reqs.create(mkReq(latest.runId, { status: 500 }));
    // net_run testId is 'cart.spec.ts::adds item'; the adapter's test name is
    // 'cart.spec.ts > adds item' — the bare title is after the last ' > '.
    const diff = networkDiffForTest(
      s.db,
      workflowId,
      'cart.spec.ts',
      'cart.spec.ts > adds item',
      true,
    );
    expect(diff).not.toBeNull();
    expect(diff!.hasFailSignal).toBe(true);
  });

  it('resolves the test by basename when the classifier passes an absolute file path', () => {
    const runs = new NetRunsRepository(s.db);
    const reqs = new NetRequestsRepository(s.db);
    const baseline = runs.create(mkRun({ isGreen: true, startedAt: '2026-06-14T00:00:01Z' }));
    reqs.create(mkReq(baseline.runId, { status: 200 }));
    const latest = runs.create(mkRun({ isGreen: false, startedAt: '2026-06-14T00:00:09Z' }));
    reqs.create(mkReq(latest.runId, { status: 503 }));
    // The capture stored testId as 'cart.spec.ts::adds item'; the classifier
    // gives an absolute path — basename fallback must still match.
    const diff = networkDiffForTest(
      s.db,
      workflowId,
      'C:\\proj\\tests\\cart.spec.ts',
      'adds item',
      false,
    );
    expect(diff).not.toBeNull();
    expect(diff!.hasFailSignal).toBe(true);
  });
});
