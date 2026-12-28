import { describe, expect, it } from 'vitest';
import type { XrayRequestEvent, XrayStepWindow } from '@qaira/shared';
import { attributeRequests } from '../../../src/xray/causality-engine.js';

// CausalityEngine is a risk hotspot: mis-attributing a request to the wrong step
// poisons every downstream diff. These golden tests pin the temporal rules.

function req(wallStart: number, url = 'https://api.test/x'): XrayRequestEvent {
  return {
    method: 'GET',
    url,
    initiator: null,
    status: 200,
    errorText: null,
    mime: 'application/json',
    fromServiceWorker: false,
    fromDiskCache: false,
    reqBody: null,
    respBody: null,
    bodyStatus: 'skipped',
    redirects: [],
    timings: {},
    wallStart,
  };
}

function win(stepId: string, startWall: number, endWall: number): XrayStepWindow {
  return { stepId, title: stepId, category: 'pw:api', startWall, endWall };
}

describe('attributeRequests', () => {
  it('attributes a request inside exactly one window to that step (temporal)', () => {
    const windows = [win('s1', 1000, 1100)];
    const [a] = attributeRequests([req(1050)], windows);
    expect(a!.stepId).toBe('s1');
    expect(a!.attribution).toBe('temporal');
  });

  it('uses the quiescence tail so a response just after the action still attaches', () => {
    const windows = [win('s1', 1000, 1100)];
    // 1300 is past endWall (1100) but within +500ms quiescence.
    const [a] = attributeRequests([req(1300)], windows, { quiescenceMs: 500 });
    expect(a!.stepId).toBe('s1');
    expect(a!.attribution).toBe('temporal');
  });

  it('marks a request inside multiple overlapping windows ambiguous → most recent', () => {
    const windows = [win('s1', 1000, 2000), win('s2', 1500, 2500)];
    const [a] = attributeRequests([req(1700)], windows, { quiescenceMs: 0 });
    expect(a!.stepId).toBe('s2'); // latest startWall wins
    expect(a!.attribution).toBe('temporal_ambiguous');
  });

  it('attributes a request outside every window to background', () => {
    const windows = [win('s1', 1000, 1100)];
    const [a] = attributeRequests([req(5000)], windows, { quiescenceMs: 500 });
    expect(a!.stepId).toBeNull();
    expect(a!.attribution).toBe('background');
  });

  it('caps the window at maxWindowMs so a runaway window does not swallow everything', () => {
    // Window 1000→1100 with a 1,000,000ms quiescence would otherwise extend to
    // 1,001,100; maxWindowMs=15000 caps the effective end at 16000.
    const windows = [win('s1', 1000, 1100)];
    const inside = attributeRequests([req(16000)], windows, {
      quiescenceMs: 1_000_000,
      maxWindowMs: 15_000,
    });
    expect(inside[0]!.stepId).toBe('s1');
    const outside = attributeRequests([req(16001)], windows, {
      quiescenceMs: 1_000_000,
      maxWindowMs: 15_000,
    });
    expect(outside[0]!.attribution).toBe('background');
  });

  it('is order-independent and pure (same input → same output)', () => {
    const windows = [win('s1', 0, 100), win('s2', 200, 300)];
    const reqs = [req(250), req(50), req(999)];
    const a = attributeRequests(reqs, windows, { quiescenceMs: 0 });
    const b = attributeRequests(reqs, windows, { quiescenceMs: 0 });
    expect(a.map((x) => [x.stepId, x.attribution])).toEqual(
      b.map((x) => [x.stepId, x.attribution]),
    );
    expect(a.map((x) => x.attribution)).toEqual(['temporal', 'temporal', 'background']);
  });

  it('returns background for every request when there are no step windows', () => {
    const out = attributeRequests([req(10), req(20)], []);
    expect(out.every((x) => x.attribution === 'background' && x.stepId === null)).toBe(true);
  });
});
