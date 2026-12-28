import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NetRequestsRepository,
  NetRunsRepository,
  NetVolatilityRepository,
  Storage,
  WorkflowsRepository,
} from '@qaira/runtime';
import { ulid, type NetRequestRow, type NetRunRow, type Workflow } from '@qaira/shared';
import { runXray, type XrayCommandOptions } from '../../../src/commands/xray.js';
import { ExitCode } from '../../../src/exit-codes.js';

let storage: Storage;
let workflowId: string;
let stdout: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  storage = Storage.open(':memory:');
  workflowId = ulid();
  const workflow: Workflow = {
    id: workflowId,
    command: 'run',
    args: {},
    state: 'completed',
    mode: 'LITE',
    status: 'succeeded',
    blockedReason: null,
    cost: { tokens: 0, usdCents: 0 },
    createdAt: '2026-08-23T00:00:00.000Z',
    updatedAt: '2026-08-23T00:00:00.000Z',
    finishedAt: '2026-08-23T00:00:00.000Z',
  };
  new WorkflowsRepository(storage.db).create(workflow);
  stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});

afterEach(() => {
  stdout.mockRestore();
  storage.close();
});

function runRow(overrides: Partial<NetRunRow> = {}): NetRunRow {
  return {
    runId: ulid(),
    workflowId,
    testId: 'tests/cart.spec.ts::adds item',
    browser: 'chromium',
    tier: 'A',
    captureLevel: 'summary',
    startedAt: '2026-08-23T00:00:00.000Z',
    isGreen: true,
    isBaseline: false,
    ...overrides,
  };
}

function requestRow(runId: string, overrides: Partial<NetRequestRow> = {}): NetRequestRow {
  return {
    id: ulid(),
    runId,
    stepId: 'checkout-step',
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
    respHash: 'response-a',
    shapeHash: 'shape-a',
    reqBodyRef: null,
    respBodyRef: null,
    bodyStatus: 'stored',
    redirectsJson: null,
    timingsJson: null,
    initiatorJson: null,
    wallStart: '2026-08-23T00:00:00.000Z',
    ...overrides,
  };
}

function seedRun(overrides: Partial<NetRunRow> = {}): NetRunRow {
  return new NetRunsRepository(storage.db).create(runRow(overrides));
}

async function invoke(options: Omit<XrayCommandOptions, 'storage'>) {
  return runXray({ ...options, storage });
}

describe('runXray show', () => {
  it('returns stable usage errors for missing captures and unknown verbs', async () => {
    expect((await invoke({ verb: 'show' })).error?.code).toBe('qaira.xray.no_capture');
    expect((await invoke({ verb: 'show', target: 'missing' })).error?.message).toContain('missing');
    expect(
      (
        await invoke({
          verb: 'unknown' as XrayCommandOptions['verb'],
        })
      ).error?.code,
    ).toBe('qaira.xray.unknown_verb');
  });

  it('renders causal groups and emits structured JSON by run or workflow', async () => {
    const run = seedRun({ isBaseline: true });
    new NetRequestsRepository(storage.db).createMany([
      requestRow(run.runId),
      requestRow(run.runId, {
        stepId: null,
        method: 'POST',
        identityKey: 'POST|api.test|/graphql',
        gqlOperation: 'AddItem',
        status: 500,
        errorText: 'upstream reset',
      }),
      requestRow(run.runId, {
        id: ulid(),
        stepId: 'failed-step',
        identityKey: 'GET|api.test|/timeout',
        status: null,
        errorText: 'request timed out',
      }),
      requestRow(run.runId, {
        id: ulid(),
        stepId: 'pending-step',
        identityKey: 'GET|api.test|/pending',
        status: null,
        errorText: null,
      }),
    ]);

    expect((await invoke({ verb: 'show', target: run.runId })).exitCode).toBe(ExitCode.SUCCESS);
    const human = stdout.mock.calls.map((call) => String(call[0])).join('');
    expect(human).toContain('★ baseline');
    expect(human).toContain('background / setup');
    expect(human).toContain('{gql:AddItem}');
    expect(human).toContain('POST  500');
    expect(human).toContain('ERR request timed out');
    expect(human).toContain('GET   —');

    stdout.mockClear();
    const jsonResult = await invoke({ verb: 'show', target: workflowId, json: true });
    expect(jsonResult.exitCode).toBe(ExitCode.SUCCESS);
    expect(jsonResult.runs).toHaveLength(1);
    expect(jsonResult.runs?.[0]).toMatchObject({
      run: { runId: run.runId },
      requests: expect.any(Array),
    });
    const parsed = JSON.parse(String(stdout.mock.calls[0]![0])) as unknown[];
    expect(parsed).toHaveLength(1);

    stdout.mockClear();
    expect((await invoke({ verb: 'show', target: run.runId, quiet: true })).exitCode).toBe(
      ExitCode.SUCCESS,
    );
    expect(stdout).not.toHaveBeenCalled();
  });
});

describe('runXray diff', () => {
  it('validates run identifiers and baseline availability', async () => {
    expect((await invoke({ verb: 'diff' })).error?.code).toBe('qaira.xray.diff_usage');
    expect((await invoke({ verb: 'diff', target: 'missing' })).error?.code).toBe(
      'qaira.xray.run_not_found',
    );

    const candidate = seedRun({ isGreen: false });
    expect((await invoke({ verb: 'diff', target: candidate.runId })).error?.code).toBe(
      'qaira.xray.no_baseline',
    );
    expect(
      (await invoke({ verb: 'diff', target: candidate.runId, target2: 'missing' })).error?.code,
    ).toBe('qaira.xray.run_not_found');
  });

  it('diffs explicit and selected baselines in human and JSON modes', async () => {
    const baseline = seedRun({
      startedAt: '2026-08-23T00:00:00.000Z',
      isBaseline: true,
    });
    const candidate = seedRun({
      startedAt: '2026-08-23T00:01:00.000Z',
      isGreen: false,
    });
    const requests = new NetRequestsRepository(storage.db);
    requests.create(requestRow(baseline.runId));
    requests.create(requestRow(candidate.runId, { status: 503, respHash: 'response-b' }));

    expect((await invoke({ verb: 'diff', target: candidate.runId })).exitCode).toBe(
      ExitCode.SUCCESS,
    );
    expect(stdout.mock.calls.map((call) => String(call[0])).join('')).toContain('ERROR_RESPONSE');

    stdout.mockClear();
    const diffResult = await invoke({
      verb: 'diff',
      target: candidate.runId,
      target2: baseline.runId,
      json: true,
    });
    expect(diffResult.exitCode).toBe(ExitCode.SUCCESS);
    expect(diffResult.diff).toMatchObject({
      runA: candidate.runId,
      runB: baseline.runId,
      divergences: expect.any(Array),
    });
    const json = JSON.parse(String(stdout.mock.calls[0]![0])) as { runA: string; runB: string };
    expect(json).toMatchObject({ runA: candidate.runId, runB: baseline.runId });

    requests.deleteByRun(candidate.runId);
    requests.create(requestRow(candidate.runId));
    stdout.mockClear();
    await invoke({ verb: 'diff', target: candidate.runId, target2: baseline.runId });
    expect(stdout.mock.calls.map((call) => String(call[0])).join('')).toContain('no divergences');
  });
});

describe('runXray baseline and volatility', () => {
  it('pins and clears baselines with stable validation errors', async () => {
    expect((await invoke({ verb: 'baseline' })).error?.code).toBe('qaira.xray.baseline_usage');
    expect((await invoke({ verb: 'baseline', target: 'missing' })).error?.code).toBe(
      'qaira.xray.run_not_found',
    );

    const run = seedRun();
    const pinned = await invoke({ verb: 'baseline', target: run.runId });
    expect(pinned.exitCode).toBe(ExitCode.SUCCESS);
    expect(pinned.baseline).toMatchObject({ action: 'set', run: { runId: run.runId } });
    expect(new NetRunsRepository(storage.db).findById(run.runId)?.isBaseline).toBe(true);

    expect((await invoke({ verb: 'baseline', sub: 'clear' })).error?.code).toBe(
      'qaira.xray.baseline_usage',
    );
    expect((await invoke({ verb: 'baseline', sub: 'clear', target: 'missing' })).error?.code).toBe(
      'qaira.xray.run_not_found',
    );
    const cleared = await invoke({ verb: 'baseline', sub: 'clear', target: run.runId });
    expect(cleared.exitCode).toBe(ExitCode.SUCCESS);
    expect(cleared.baseline).toMatchObject({ action: 'clear', run: { runId: run.runId } });
    expect(new NetRunsRepository(storage.db).findById(run.runId)?.isBaseline).toBe(false);
    expect((await invoke({ verb: 'baseline', sub: 'invalid' })).error?.code).toBe(
      'qaira.xray.baseline_usage',
    );
  });

  it('shows, serializes, and resets learned volatility', async () => {
    expect((await invoke({ verb: 'volatility' })).error?.code).toBe('qaira.xray.volatility_usage');

    await invoke({ verb: 'volatility', target: 'test-with-no-runs' });
    expect(stdout.mock.calls.map((call) => String(call[0])).join('')).toContain(
      'needs ≥2 green runs',
    );

    const testId = 'tests/stable.spec.ts::loads';
    seedRun({ testId, startedAt: '2026-08-23T00:00:00.000Z' });
    seedRun({ testId, startedAt: '2026-08-23T00:01:00.000Z' });
    stdout.mockClear();
    await invoke({ verb: 'volatility', target: testId });
    expect(stdout.mock.calls.map((call) => String(call[0])).join('')).toContain(
      'green runs were identical',
    );

    const volatility = new NetVolatilityRepository(storage.db);
    volatility.mark({
      testId,
      identityKey: 'GET|api.test|/profile',
      jsonPath: '$.requestId',
      kind: 'value',
      learnedAt: '2026-08-23T00:02:00.000Z',
    });
    stdout.mockClear();
    await invoke({ verb: 'volatility', target: testId });
    expect(stdout.mock.calls.map((call) => String(call[0])).join('')).toContain('[value]');

    stdout.mockClear();
    const shown = await invoke({ verb: 'volatility', target: testId, json: true });
    expect(shown.volatility).toMatchObject({
      action: 'show',
      target: testId,
      rows: expect.any(Array),
    });
    expect(JSON.parse(String(stdout.mock.calls[0]![0]))).toHaveLength(1);

    const reset = await invoke({ verb: 'volatility', sub: 'reset', target: testId });
    expect(reset.exitCode).toBe(ExitCode.SUCCESS);
    expect(reset.volatility).toEqual({ action: 'reset', target: testId, cleared: 1 });
    expect(volatility.listByTest(testId)).toHaveLength(0);
    stdout.mockClear();
    expect((await invoke({ verb: 'volatility', sub: 'reset' })).exitCode).toBe(ExitCode.SUCCESS);
    expect(stdout.mock.calls.map((call) => String(call[0])).join('')).toContain(
      'cleared 0 learned volatility entries.',
    );
    expect((await invoke({ verb: 'volatility', sub: 'invalid' })).error?.code).toBe(
      'qaira.xray.volatility_usage',
    );
  });
});

// Live test H7: `qaira run` prints "Run <id>" (the execution run), but the
// xray verbs only knew capture ids and workflow ids.
describe('runXray — the run id `qaira run` prints', () => {
  function seedExecutionRun(): string {
    const id = ulid();
    storage.db
      .prepare(
        `INSERT INTO runs (id, workflow_id, test_pattern, status, passed_count, failed_count,
           flaky_count, skipped_count, duration_ms, artifacts_path, started_at, finished_at)
         VALUES (?, ?, NULL, 'passed', 1, 0, 0, 0, 10, '/tmp/run', ?, ?)`,
      )
      .run(id, workflowId, '2026-08-23T00:00:00.000Z', '2026-08-23T00:00:01.000Z');
    return id;
  }

  it('show accepts it and lists that run’s captures', async () => {
    const capture = seedRun();
    const execId = seedExecutionRun();
    const result = await invoke({ verb: 'show', target: execId });
    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    expect(result.runs?.map((r) => r.run.runId)).toEqual([capture.runId]);
  });

  it('diff accepts it when the run captured one test', async () => {
    const baseline = seedRun({ startedAt: '2026-08-22T00:00:00.000Z' });
    void baseline;
    const capture = seedRun({ isGreen: false });
    const execId = seedExecutionRun();
    const result = await invoke({ verb: 'diff', target: execId });
    expect(result.error).toBeUndefined();
    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    expect(JSON.stringify(result)).toContain(capture.runId);
  });

  it('diff lists the capture ids when the run captured several tests', async () => {
    const a = seedRun({ testId: 'cart.spec.ts::a' });
    const b = seedRun({ testId: 'cart.spec.ts::b' });
    const execId = seedExecutionRun();
    const result = await invoke({ verb: 'diff', target: execId });
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(result.error?.message).toContain(a.runId);
    expect(result.error?.message).toContain(b.runId);
  });
});

// OpenAI live run (Q11/O19): the printed run id still failed as diff's second
// argument and for baseline set, `xray show` needed a target, and a run with
// no browser traffic (API tests) was told to "run --xray first".
describe('runXray — run ids everywhere', () => {
  function seedExecutionRun(startedAt: string, finishedAt: string): string {
    const id = ulid();
    storage.db
      .prepare(
        `INSERT INTO runs (id, workflow_id, test_pattern, status, passed_count, failed_count,
           flaky_count, skipped_count, duration_ms, artifacts_path, started_at, finished_at)
         VALUES (?, ?, NULL, 'passed', 1, 0, 0, 0, 10, '/tmp/run', ?, ?)`,
      )
      .run(id, workflowId, startedAt, finishedAt);
    return id;
  }

  it('diff takes a run id as its second argument, matching the same test', async () => {
    const older = seedRun({ startedAt: '2026-08-20T00:00:00.500Z' });
    seedRun({ testId: 'tests/other.spec.ts::x', startedAt: '2026-08-20T00:00:00.600Z' });
    const execOld = seedExecutionRun('2026-08-20T00:00:00.000Z', '2026-08-20T00:00:01.000Z');
    const newer = seedRun({ startedAt: '2026-08-21T00:00:00.500Z' });
    const execNew = seedExecutionRun('2026-08-21T00:00:00.000Z', '2026-08-21T00:00:01.000Z');
    const result = await invoke({ verb: 'diff', target: execNew, target2: execOld });
    expect(result.error).toBeUndefined();
    expect(result.diff).toMatchObject({ runA: newer.runId, runB: older.runId });
  });

  it('baseline set takes a run id that captured one test', async () => {
    const capture = seedRun();
    const execId = seedExecutionRun('2026-08-23T00:00:00.000Z', '2026-08-23T00:00:01.000Z');
    const result = await invoke({ verb: 'baseline', sub: 'set', target: execId });
    expect(result.error).toBeUndefined();
    expect(result.baseline?.run.runId).toBe(capture.runId);
  });

  it('show without a target shows the latest capture', async () => {
    const capture = seedRun();
    const result = await invoke({ verb: 'show' });
    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    expect(result.runs?.map((r) => r.run.runId)).toEqual([capture.runId]);
  });

  it('explains a run that recorded no browser traffic', async () => {
    const execId = seedExecutionRun('2026-08-23T00:00:00.000Z', '2026-08-23T00:00:01.000Z');
    const result = await invoke({ verb: 'show', target: execId });
    expect(result.error?.code).toBe('qaira.xray.no_capture');
    expect(result.error?.message).toMatch(/browser traffic/);
  });
});
