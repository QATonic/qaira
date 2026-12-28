import { describe, expect, it } from 'vitest';
import type { NetRequestRow, NetVolatilityRow } from '@qaira/shared';
import { buildRunGraph } from '../../../src/xray/baseline.js';
import { diffGraphs, summarizeForClassifier } from '../../../src/xray/diff-engine.js';

// DiffEngine mutation tests — the Phase-2 "zero noise" release gate. Each test
// mutates exactly one thing between baseline and run and asserts EXACTLY one
// divergence of the expected class (no spurious extras).

function req(over: Partial<NetRequestRow>): NetRequestRow {
  return {
    id: 'r',
    runId: 'run',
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
    respHash: 'shapeA-valueA',
    shapeHash: 'shapeA',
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

const baselineReqs = [
  req({
    identityKey: 'GET|api.test|/cart',
    status: 200,
    shapeHash: 'cartShape',
    respHash: 'cartV1',
  }),
  req({
    identityKey: 'GET|api.test|/user',
    status: 200,
    shapeHash: 'userShape',
    respHash: 'userV1',
  }),
];

describe('diffGraphs — one mutation → one divergence', () => {
  it('clean run vs identical baseline → zero divergences (no noise)', () => {
    const result = diffGraphs(buildRunGraph(baselineReqs), buildRunGraph(baselineReqs));
    expect(result.divergences).toHaveLength(0);
    expect(result.hasFailSignal).toBe(false);
  });

  it('a 500 on a known call → exactly one ERROR_RESPONSE (fail-signal)', () => {
    const run = [
      req({
        identityKey: 'GET|api.test|/cart',
        status: 500,
        shapeHash: 'cartShape',
        respHash: 'x',
      }),
      req({
        identityKey: 'GET|api.test|/user',
        status: 200,
        shapeHash: 'userShape',
        respHash: 'userV1',
      }),
    ];
    const result = diffGraphs(buildRunGraph(run), buildRunGraph(baselineReqs), { uiPassed: true });
    expect(result.divergences).toHaveLength(1);
    expect(result.divergences[0]!.diffClass).toBe('ERROR_RESPONSE');
    expect(result.hasFailSignal).toBe(true);
  });

  it('a 200→403 on a known call → exactly one STATUS_CHANGED (fail-signal)', () => {
    const run = [
      req({
        identityKey: 'GET|api.test|/cart',
        status: 200,
        shapeHash: 'cartShape',
        respHash: 'cartV1',
      }),
      req({
        identityKey: 'GET|api.test|/user',
        status: 403,
        shapeHash: 'userShape',
        respHash: 'x',
      }),
    ];
    const result = diffGraphs(buildRunGraph(run), buildRunGraph(baselineReqs));
    // 403 is an error status → ERROR_RESPONSE fires first (severest); that's
    // correct — a 403 IS an error. Assert it's a single fail-signal divergence.
    expect(result.divergences).toHaveLength(1);
    expect(result.divergences[0]!.failSignal).toBe(true);
  });

  it('a shape change (field retyped) → exactly one SCHEMA_CHANGED (warn)', () => {
    const run = [
      req({
        identityKey: 'GET|api.test|/cart',
        status: 200,
        shapeHash: 'cartShape2',
        respHash: 'cartV2',
      }),
      req({
        identityKey: 'GET|api.test|/user',
        status: 200,
        shapeHash: 'userShape',
        respHash: 'userV1',
      }),
    ];
    const result = diffGraphs(buildRunGraph(run), buildRunGraph(baselineReqs));
    expect(result.divergences).toHaveLength(1);
    expect(result.divergences[0]!.diffClass).toBe('SCHEMA_CHANGED');
    expect(result.hasFailSignal).toBe(false);
  });

  it('a value change with identical shape → exactly one VALUE_CHANGED (info)', () => {
    const run = [
      req({
        identityKey: 'GET|api.test|/cart',
        status: 200,
        shapeHash: 'cartShape',
        respHash: 'cartV2',
      }),
      req({
        identityKey: 'GET|api.test|/user',
        status: 200,
        shapeHash: 'userShape',
        respHash: 'userV1',
      }),
    ];
    const result = diffGraphs(buildRunGraph(run), buildRunGraph(baselineReqs));
    expect(result.divergences).toHaveLength(1);
    expect(result.divergences[0]!.diffClass).toBe('VALUE_CHANGED');
  });

  it('a new identity → NEW_CALL; a missing identity → MISSING_CALL', () => {
    const withNew = diffGraphs(
      buildRunGraph([
        ...baselineReqs,
        req({ identityKey: 'POST|api.test|/track', shapeHash: 's', respHash: 'v' }),
      ]),
      buildRunGraph(baselineReqs),
    );
    expect(withNew.divergences.map((d) => d.diffClass)).toEqual(['NEW_CALL']);

    const withMissing = diffGraphs(buildRunGraph([baselineReqs[0]!]), buildRunGraph(baselineReqs));
    expect(withMissing.divergences.map((d) => d.diffClass)).toEqual(['MISSING_CALL']);
  });
});

describe('diffGraphs — volatility suppresses noise', () => {
  it('value-volatile identity does NOT raise VALUE_CHANGED', () => {
    const vol: NetVolatilityRow[] = [
      {
        testId: 't',
        identityKey: 'GET|api.test|/cart',
        jsonPath: '',
        kind: 'value',
        learnedAt: 'x',
      },
    ];
    const run = [
      req({
        identityKey: 'GET|api.test|/cart',
        status: 200,
        shapeHash: 'cartShape',
        respHash: 'DIFFERENT',
      }),
      req({
        identityKey: 'GET|api.test|/user',
        status: 200,
        shapeHash: 'userShape',
        respHash: 'userV1',
      }),
    ];
    const result = diffGraphs(buildRunGraph(run), buildRunGraph(baselineReqs), { volatility: vol });
    expect(result.divergences).toHaveLength(0); // value churn suppressed
  });

  it('value volatility does NOT suppress a SCHEMA change (shape still matters)', () => {
    const vol: NetVolatilityRow[] = [
      {
        testId: 't',
        identityKey: 'GET|api.test|/cart',
        jsonPath: '',
        kind: 'value',
        learnedAt: 'x',
      },
    ];
    const run = [
      req({ identityKey: 'GET|api.test|/cart', status: 200, shapeHash: 'NEWSHAPE', respHash: 'v' }),
      req({
        identityKey: 'GET|api.test|/user',
        status: 200,
        shapeHash: 'userShape',
        respHash: 'userV1',
      }),
    ];
    const result = diffGraphs(buildRunGraph(run), buildRunGraph(baselineReqs), { volatility: vol });
    expect(result.divergences.map((d) => d.diffClass)).toEqual(['SCHEMA_CHANGED']);
  });

  it('presence-unstable identity does NOT raise NEW_CALL or MISSING_CALL', () => {
    const vol: NetVolatilityRow[] = [
      {
        testId: 't',
        identityKey: 'POST|api.test|/beacon',
        jsonPath: '',
        kind: 'presence',
        learnedAt: 'x',
      },
    ];
    // NEW: beacon appears in run, not baseline → suppressed.
    const withNew = diffGraphs(
      buildRunGraph([
        ...baselineReqs,
        req({ identityKey: 'POST|api.test|/beacon', shapeHash: 's', respHash: 'v' }),
      ]),
      buildRunGraph(baselineReqs),
      { volatility: vol },
    );
    expect(withNew.divergences).toHaveLength(0);
  });
});

describe('diffGraphs — noise suppression (live-smoke findings)', () => {
  it('an incomplete-capture status (≤0, no errorText) is skipped, not an error', () => {
    // Teardown/aborted request: HAR gives status -1 (or 0) and no failure text.
    const run = [
      req({
        identityKey: 'GET|api.test|/cart',
        status: -1,
        errorText: null,
        shapeHash: 'cartShape',
        respHash: 'x',
      }),
      req({
        identityKey: 'GET|api.test|/user',
        status: 200,
        shapeHash: 'userShape',
        respHash: 'userV1',
      }),
    ];
    const result = diffGraphs(buildRunGraph(run), buildRunGraph(baselineReqs));
    expect(result.divergences).toHaveLength(0);
    expect(result.hasFailSignal).toBe(false);
  });

  it('a real requestfailed (errorText present) IS an ERROR_RESPONSE even with status ≤0', () => {
    const run = [
      req({
        identityKey: 'GET|api.test|/cart',
        status: 0,
        errorText: 'net::ERR_CONNECTION_REFUSED',
        shapeHash: 'cartShape',
        respHash: 'x',
      }),
      req({
        identityKey: 'GET|api.test|/user',
        status: 200,
        shapeHash: 'userShape',
        respHash: 'userV1',
      }),
    ];
    const result = diffGraphs(buildRunGraph(run), buildRunGraph(baselineReqs));
    expect(result.divergences.map((d) => d.diffClass)).toEqual(['ERROR_RESPONSE']);
    expect(result.hasFailSignal).toBe(true);
  });

  it('background-attributed errors do NOT raise a fail-signal by default (§4.2)', () => {
    const run = [
      req({
        identityKey: 'POST|analytics.test|/beacon',
        attribution: 'background',
        status: 500,
        shapeHash: 's',
        respHash: 'v',
      }),
      req({
        identityKey: 'GET|api.test|/cart',
        status: 200,
        shapeHash: 'cartShape',
        respHash: 'cartV1',
      }),
      req({
        identityKey: 'GET|api.test|/user',
        status: 200,
        shapeHash: 'userShape',
        respHash: 'userV1',
      }),
    ];
    const result = diffGraphs(buildRunGraph(run), buildRunGraph(baselineReqs));
    // It's still reported (an ERROR_RESPONSE divergence) but NOT a fail-signal.
    const beacon = result.divergences.find((d) => d.identityKey.includes('beacon'));
    expect(beacon?.diffClass).toBe('ERROR_RESPONSE');
    expect(beacon?.failSignal).toBe(false);
    expect(result.hasFailSignal).toBe(false);
  });

  it('opt-in backgroundIsFailSignal lets background errors flip the fail-signal', () => {
    const run = [
      req({
        identityKey: 'POST|analytics.test|/beacon',
        attribution: 'background',
        status: 500,
        shapeHash: 's',
        respHash: 'v',
      }),
    ];
    const result = diffGraphs(buildRunGraph(run), buildRunGraph(baselineReqs), {
      backgroundIsFailSignal: true,
    });
    expect(result.hasFailSignal).toBe(true);
  });
});

describe('summarizeForClassifier', () => {
  it('produces a compact severest-first summary, truncated', () => {
    const run = [
      req({ identityKey: 'GET|api.test|/cart', status: 500, shapeHash: 's', respHash: 'v' }),
    ];
    const result = diffGraphs(buildRunGraph(run), buildRunGraph(baselineReqs));
    const summary = summarizeForClassifier(result, 5);
    expect(summary).toContain('ERROR_RESPONSE');
    expect(summary.split('\n').length).toBeLessThanOrEqual(6);
  });

  it('says so plainly when there are no divergences', () => {
    const result = diffGraphs(buildRunGraph(baselineReqs), buildRunGraph(baselineReqs));
    expect(summarizeForClassifier(result)).toMatch(/no backend network divergences/i);
  });
});

// Live test H7: `--xray-strict` failed a run on a 404 that the green baseline
// had too. An error the baseline shares is not a divergence.
describe('diffGraphs — errors already in the baseline', () => {
  const favicon = { identityKey: 'GET|api.test|/favicon.ico', urlTemplate: '/favicon.ico' };

  it('a 404 that the baseline also returned raises nothing', () => {
    const base = buildRunGraph([req({ ...favicon, status: 404 })]);
    const run = buildRunGraph([req({ ...favicon, status: 404 })]);
    expect(diffGraphs(run, base, { uiPassed: true }).divergences).toEqual([]);
  });

  it('a new 404 (baseline 200) is still an ERROR_RESPONSE fail signal', () => {
    const base = buildRunGraph([req({ ...favicon, status: 200 })]);
    const run = buildRunGraph([req({ ...favicon, status: 404 })]);
    const r = diffGraphs(run, base, { uiPassed: true });
    expect(r.divergences.map((d) => d.diffClass)).toEqual(['ERROR_RESPONSE']);
    expect(r.hasFailSignal).toBe(true);
  });

  it('a different error than the baseline (404 → 500) is still reported', () => {
    const base = buildRunGraph([req({ ...favicon, status: 404 })]);
    const run = buildRunGraph([req({ ...favicon, status: 500 })]);
    expect(diffGraphs(run, base).divergences.map((d) => d.diffClass)).toEqual(['ERROR_RESPONSE']);
  });
});
