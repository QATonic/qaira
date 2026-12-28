import { describe, expect, it } from 'vitest';
import {
  NetRequestRow,
  NetRunRow,
  NetVolatilityRow,
  XrayRequestEvent,
  XrayStepWindow,
} from '../../../src/schemas/xray.js';

describe('XrayRequestEvent', () => {
  it('applies safe defaults at the untyped capture boundary', () => {
    expect(
      XrayRequestEvent.parse({
        method: 'GET',
        url: 'https://example.test/api/users/42',
        wallStart: 1_777_777_777_000,
      }),
    ).toEqual({
      method: 'GET',
      url: 'https://example.test/api/users/42',
      initiator: null,
      status: null,
      errorText: null,
      mime: null,
      fromServiceWorker: false,
      fromDiskCache: false,
      reqBody: null,
      respBody: null,
      bodyStatus: 'skipped',
      redirects: [],
      timings: {},
      wallStart: 1_777_777_777_000,
    });
  });

  it('accepts captured metadata and rejects malformed integer fields', () => {
    expect(
      XrayRequestEvent.parse({
        method: 'POST',
        url: 'https://example.test/graphql',
        initiator: { type: 'script' },
        status: 201,
        bodyStatus: 'stored',
        redirects: [{ url: 'https://example.test/login', status: 302 }],
        timings: { total: 12.5 },
        wallStart: 1,
      }).initiator,
    ).toEqual({ type: 'script', url: null });

    expect(() =>
      XrayRequestEvent.parse({
        method: 'GET',
        url: 'https://example.test',
        status: 200.5,
        wallStart: 1,
      }),
    ).toThrow();
  });
});

describe('Xray persistence schemas', () => {
  it('validates step windows and supplies net-run flags', () => {
    expect(
      XrayStepWindow.parse({
        stepId: 'step-1',
        title: 'open profile',
        category: 'pw:api',
        startWall: 10,
        endWall: 20,
      }).endWall,
    ).toBe(20);

    expect(
      NetRunRow.parse({
        runId: 'run-1',
        workflowId: 'workflow-1',
        testId: 'test-1',
        browser: 'chromium',
        tier: 'B',
        captureLevel: 'summary',
        startedAt: '2026-08-23T00:00:00.000Z',
      }),
    ).toMatchObject({ isGreen: false, isBaseline: false });
  });

  it('accepts normalized request and volatility rows', () => {
    const request = {
      id: 'request-1',
      runId: 'run-1',
      stepId: null,
      attribution: 'background',
      targetType: 'service_worker',
      method: 'GET',
      urlRaw: 'https://example.test/health',
      urlTemplate: 'https://example.test/health',
      gqlOperation: null,
      identityKey: 'GET https://example.test/health',
      status: 200,
      errorText: null,
      mime: 'application/json',
      reqHash: null,
      respHash: null,
      shapeHash: null,
      reqBodyRef: null,
      respBodyRef: null,
      bodyStatus: 'skipped',
      redirectsJson: null,
      timingsJson: null,
      initiatorJson: null,
      wallStart: '2026-08-23T00:00:00.000Z',
    } as const;

    expect(NetRequestRow.parse(request).targetType).toBe('service_worker');
    expect(
      NetVolatilityRow.parse({
        testId: 'test-1',
        identityKey: request.identityKey,
        jsonPath: '$.requestId',
        kind: 'value',
        learnedAt: '2026-08-23T00:00:00.000Z',
      }).kind,
    ).toBe('value');
    expect(() => NetRequestRow.parse({ ...request, attribution: 'guessed' })).toThrow();
  });
});
