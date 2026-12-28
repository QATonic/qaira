import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { ulid, type NetRunRow, type NetRequestRow } from '@qaira/shared';
import { Storage } from '../../../src/storage/db.js';
import { WorkflowsRepository } from '../../../src/storage/repositories/workflows.js';
import { NetRunsRepository } from '../../../src/storage/repositories/net-runs.js';
import { NetRequestsRepository } from '../../../src/storage/repositories/net-requests.js';
import { NetVolatilityRepository } from '../../../src/storage/repositories/net-volatility.js';
import { BaselineSelector, buildRunGraph } from '../../../src/xray/baseline.js';
import { learnVolatility, VolatilityLearner } from '../../../src/xray/volatility.js';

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

function mkRun(over: Partial<NetRunRow> = {}): NetRunRow {
  return {
    runId: ulid(),
    workflowId,
    testId: 'cart.spec.ts::adds',
    browser: 'chromium',
    tier: 'A',
    captureLevel: 'summary',
    startedAt: new Date(Date.parse('2026-06-14T00:00:00Z') + Math.random()).toISOString(),
    isGreen: true,
    isBaseline: false,
    ...over,
  };
}

function mkReq(runId: string, over: Partial<NetRequestRow> = {}): NetRequestRow {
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

describe('learnVolatility (pure)', () => {
  it('marks value volatility when value differs but shape is identical across two green runs', () => {
    const gA = buildRunGraph([mkReq('a', { respHash: 'v1', shapeHash: 'shape1' })]);
    const gB = buildRunGraph([mkReq('b', { respHash: 'v2', shapeHash: 'shape1' })]);
    const rows = learnVolatility('t', gA, gB, 'now');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind).toBe('value');
    expect(rows[0]!.identityKey).toBe('GET|api.test|/cart');
  });

  it('does NOT mark value volatility when the shape also changed', () => {
    const gA = buildRunGraph([mkReq('a', { respHash: 'v1', shapeHash: 'shape1' })]);
    const gB = buildRunGraph([mkReq('b', { respHash: 'v2', shapeHash: 'shape2' })]);
    expect(learnVolatility('t', gA, gB, 'now')).toHaveLength(0);
  });

  it('marks presence instability for an identity in only one of the two runs', () => {
    const gA = buildRunGraph([
      mkReq('a', { identityKey: 'GET|api.test|/cart' }),
      mkReq('a', { identityKey: 'POST|api.test|/beacon' }),
    ]);
    const gB = buildRunGraph([mkReq('b', { identityKey: 'GET|api.test|/cart' })]);
    const rows = learnVolatility('t', gA, gB, 'now');
    expect(
      rows.some((r) => r.kind === 'presence' && r.identityKey === 'POST|api.test|/beacon'),
    ).toBe(true);
  });
});

describe('VolatilityLearner (persisted)', () => {
  it('no-ops until two green runs exist, then learns', () => {
    const runs = new NetRunsRepository(s.db);
    const reqs = new NetRequestsRepository(s.db);
    const learner = new VolatilityLearner(s.db);

    const r1 = runs.create(mkRun({ isGreen: true }));
    reqs.create(mkReq(r1.runId, { respHash: 'v1', shapeHash: 'shape1' }));
    expect(learner.learnForTest('cart.spec.ts::adds', 'chromium', 'now')).toBe(0); // 1 green

    const r2 = runs.create(mkRun({ isGreen: true }));
    reqs.create(mkReq(r2.runId, { respHash: 'v2', shapeHash: 'shape1' }));
    expect(learner.learnForTest('cart.spec.ts::adds', 'chromium', 'now')).toBe(1); // value volatile

    const stored = new NetVolatilityRepository(s.db).listByTest('cart.spec.ts::adds');
    expect(stored).toHaveLength(1);
    expect(stored[0]!.kind).toBe('value');
  });
});

describe('BaselineSelector', () => {
  it('selects the most recent green run, excluding a given run', () => {
    const runs = new NetRunsRepository(s.db);
    const sel = new BaselineSelector(s.db);
    const older = runs.create(mkRun({ isGreen: true, startedAt: '2026-06-14T00:00:01Z' }));
    const newer = runs.create(mkRun({ isGreen: true, startedAt: '2026-06-14T00:00:02Z' }));
    expect(sel.select('cart.spec.ts::adds', 'chromium')!.runId).toBe(newer.runId);
    // Exclude the newest → falls back to the older green run.
    expect(sel.select('cart.spec.ts::adds', 'chromium', newer.runId)!.runId).toBe(older.runId);
  });

  it('prefers a pinned baseline over the most recent green', () => {
    const runs = new NetRunsRepository(s.db);
    const sel = new BaselineSelector(s.db);
    const pinned = runs.create(mkRun({ isGreen: true, startedAt: '2026-06-14T00:00:01Z' }));
    runs.create(mkRun({ isGreen: true, startedAt: '2026-06-14T00:00:09Z' }));
    sel.pin(pinned.runId);
    expect(sel.select('cart.spec.ts::adds', 'chromium')!.runId).toBe(pinned.runId);
  });

  it('returns null when there is no green run', () => {
    new NetRunsRepository(s.db).create(mkRun({ isGreen: false }));
    expect(new BaselineSelector(s.db).select('cart.spec.ts::adds', 'chromium')).toBeNull();
  });

  it('pin clears any prior pin for the same (test, browser)', () => {
    const runs = new NetRunsRepository(s.db);
    const sel = new BaselineSelector(s.db);
    const a = runs.create(mkRun({ isGreen: true }));
    const b = runs.create(mkRun({ isGreen: true }));
    sel.pin(a.runId);
    sel.pin(b.runId);
    expect(runs.findById(a.runId)!.isBaseline).toBe(false);
    expect(runs.findById(b.runId)!.isBaseline).toBe(true);
  });
});

// OpenAI live run (O5): a baseline captured against staging was diffed against
// a local run, so every request "changed" (different host); and hashed static
// bundles showed up as added/removed calls.
describe('BaselineSelector — environments', () => {
  const page = (runId: string, host: string): NetRequestRow =>
    mkReq(runId, {
      urlRaw: `https://${host}/`,
      urlTemplate: '/',
      identityKey: `GET|${host}|/`,
      mime: 'text/html',
      wallStart: '2026-06-14T00:00:00Z',
    });

  it('picks a baseline from the same environment as the run', () => {
    const runs = new NetRunsRepository(s.db);
    const reqs = new NetRequestsRepository(s.db);
    const local = runs.create(mkRun({ isGreen: true, startedAt: '2026-06-14T00:00:01Z' }));
    const staging = runs.create(mkRun({ isGreen: true, startedAt: '2026-06-14T00:00:05Z' }));
    const current = runs.create(mkRun({ isGreen: false, startedAt: '2026-06-14T00:00:09Z' }));
    reqs.createMany([page(local.runId, 'localhost'), page(staging.runId, 'staging.example')]);
    reqs.createMany([page(current.runId, 'localhost')]);
    expect(
      new BaselineSelector(s.db).select('cart.spec.ts::adds', 'chromium', current.runId)!.runId,
    ).toBe(local.runId);
  });

  it('has no baseline when only another environment was captured', () => {
    const runs = new NetRunsRepository(s.db);
    const reqs = new NetRequestsRepository(s.db);
    const staging = runs.create(mkRun({ isGreen: true, startedAt: '2026-06-14T00:00:05Z' }));
    const current = runs.create(mkRun({ isGreen: false, startedAt: '2026-06-14T00:00:09Z' }));
    reqs.createMany([page(staging.runId, 'staging.example'), page(current.runId, 'localhost')]);
    expect(
      new BaselineSelector(s.db).select('cart.spec.ts::adds', 'chromium', current.runId),
    ).toBeNull();
  });
});

describe('buildRunGraph — static assets', () => {
  it('leaves scripts, styles, images and fonts out of the diffable graph', () => {
    const runId = ulid();
    const graph = buildRunGraph([
      mkReq(runId),
      mkReq(runId, {
        identityKey: 'GET|app.test|/main.3f9a.js',
        urlRaw: 'https://app.test/main.3f9a.js',
        mime: 'application/javascript',
      }),
      mkReq(runId, {
        identityKey: 'GET|app.test|/site.css',
        urlRaw: 'https://app.test/site.css',
        mime: 'text/css',
      }),
      mkReq(runId, {
        identityKey: 'GET|app.test|/logo.png',
        urlRaw: 'https://app.test/logo.png',
        mime: 'image/png',
      }),
      mkReq(runId, {
        identityKey: 'GET|fonts.test|/f.woff2',
        urlRaw: 'https://fonts.test/f.woff2',
        mime: 'font/woff2',
      }),
    ]);
    expect([...graph.keys()]).toEqual(['GET|api.test|/cart']);
  });
});
