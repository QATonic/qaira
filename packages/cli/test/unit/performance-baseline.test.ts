import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  aggregateWorkflows,
  assessPerformance,
  auditFailed,
  auditMaxAttempts,
  budgets,
  chooseAuditAttempt,
  compilerWorkload,
  emptyCompilerBaselines,
  registerCompilerBaseline,
  summarizeLatencySamples,
} from '../../../../scripts/lib/performance-policy.mjs';

const key = 'win32-x64-node24';
const legacy = JSON.parse(
  readFileSync(new URL('../../../../test/perf/baseline.json', import.meta.url), 'utf8'),
);
const metadata = { recordedAt: '2026-08-31T00:00:00.000Z', nodeVersion: '24.15.0' };

function input(actual: Record<string, number> = {}) {
  const metrics = {
    cliAttributableMs: 20,
    auditAppendP99Ms: 3.8,
    workflowPeakRssMb: 180,
    ...actual,
  };
  return {
    key,
    legacy: structuredClone(legacy),
    compiler: emptyCompilerBaselines(),
    metrics,
    workflow: {
      ...compilerWorkload,
      compilerVersion: '5.9.3',
      sourceSha256: 'a'.repeat(64),
      declarationsSha256: 'b'.repeat(64),
      trialPeakRssMb: [
        metrics.workflowPeakRssMb,
        metrics.workflowPeakRssMb,
        metrics.workflowPeakRssMb,
      ],
    },
  };
}

function withBaseline(actual: Record<string, number> = {}, baseline = 180) {
  const result = input(actual);
  result.compiler = registerCompilerBaseline(input({ workflowPeakRssMb: baseline }), metadata);
  return result;
}

describe('compiler-workload performance policy', () => {
  it('summarizes latency samples without hiding budget-boundary outliers', () => {
    const samples = Array.from({ length: 100 }, (_, index) => index / 10);
    expect(summarizeLatencySamples(samples, 5)).toEqual({
      p50Ms: 4.9,
      p95Ms: 9.4,
      p99Ms: 9.8,
      maxMs: 9.9,
      overBudgetCount: 50,
    });
  });

  it.each([[], [NaN], [-0.01]])('rejects invalid latency samples %j', (samples) => {
    expect(() => summarizeLatencySamples(samples, 5)).toThrow();
  });

  it('preserves historical measurements and keeps startup/audit comparisons', () => {
    const measurement = input();
    const before = structuredClone(measurement);
    const result = assessPerformance(measurement);
    expect(result.failures).toEqual([]);
    expect(result.relativeBaselines).toEqual({ cliAttributableMs: 17.57, auditAppendP99Ms: 4.08 });
    expect(result.missingBaselines).toEqual(['workflowPeakRssMb']);
    expect(legacy.entries[key].metrics.workflowPeakRssMb).toBe(104.88);
    const registered = registerCompilerBaseline(measurement, metadata);
    expect(registered.entries[key].metrics).toEqual({ workflowPeakRssMb: 180 });
    expect(measurement).toEqual(before);
  });

  it('reports absolute-only checks for a new Node/OS key, without falling back', () => {
    const measurement = withBaseline();
    measurement.key = 'linux-arm64-node99';
    const result = assessPerformance(measurement);
    expect(result.relativeBaselines).toEqual({});
    expect(result.missingBaselines).toEqual(Object.keys(budgets));
  });

  it.each([
    [233.99, 0, 0],
    [234, 1, 0],
    [269.99, 1, 0],
    [270, 0, 1],
  ])('keeps the 30/50 percent thresholds at %s MB', (peak, warnings, failures) => {
    const result = assessPerformance(withBaseline({ workflowPeakRssMb: peak }));
    expect(result.warnings).toHaveLength(warnings);
    expect(result.failures).toHaveLength(failures);
  });

  it.each(Object.entries(budgets))('fails at the exact absolute %s budget', (name, value) => {
    const measurement = input({ [name]: value });
    expect(assessPerformance(measurement).failures.join()).toContain('absolute budget');
    expect(() => registerCompilerBaseline(measurement, metadata)).toThrow('Cannot record failing');
    expect(measurement.compiler.entries).toEqual({});
  });

  it.each([
    ['cliAttributableMs', 10, 24],
    ['auditAppendP99Ms', 0.5, 0.7],
    ['workflowPeakRssMb', 10, 14],
  ])('retains the %s noise floor', (name, baseline, value) => {
    const measurement = withBaseline(
      { [name]: value },
      name === 'workflowPeakRssMb' ? baseline : 180,
    );
    if (name !== 'workflowPeakRssMb') measurement.legacy.entries[key].metrics[name] = baseline;
    expect(assessPerformance(measurement).failures).toEqual([]);
    expect(assessPerformance(measurement).warnings).toEqual([]);
  });

  it.each([
    ['cliAttributableMs', 10, 35],
    ['auditAppendP99Ms', 0.5, 0.75],
    ['workflowPeakRssMb', 10, 20],
  ])('compares at the exact %s noise floor', (name, baseline, value) => {
    const measurement = withBaseline(
      { [name]: value },
      name === 'workflowPeakRssMb' ? baseline : 180,
    );
    if (name !== 'workflowPeakRssMb') measurement.legacy.entries[key].metrics[name] = baseline;
    expect(assessPerformance(measurement).failures).toHaveLength(1);
  });

  it('does not bypass startup or audit regressions when registering compiler memory', () => {
    for (const metrics of [{ cliAttributableMs: 43 }, { auditAppendP99Ms: 4.5 }]) {
      const measurement = input(metrics);
      measurement.legacy.entries[key].metrics.auditAppendP99Ms = 2;
      expect(() => registerCompilerBaseline(measurement, metadata)).toThrow('regressed');
    }
  });

  it('refuses replacement of a baseline and retains other host entries', () => {
    const measurement = withBaseline();
    expect(() => registerCompilerBaseline(measurement, metadata)).toThrow('refusing to overwrite');
    const previous = structuredClone(measurement.compiler);
    measurement.key = 'linux-x64-node22';
    const registered = registerCompilerBaseline(measurement, metadata);
    expect(registered.entries[key]).toEqual(previous.entries[key]);
    expect(Object.keys(registered.entries)).toHaveLength(2);
    expect(measurement.compiler).toEqual(previous);
  });

  it('keeps comparing after a compiler upgrade', () => {
    const measurement = withBaseline({ workflowPeakRssMb: 270 });
    measurement.workflow.compilerVersion = '5.10.0';
    expect(assessPerformance(measurement).failures[0]).toContain('50%');
  });

  it.each(['sourceSha256', 'declarationsSha256', 'validationProfile', 'scenarios'])(
    'fails on changed %s instead of resetting the baseline',
    (name) => {
      const measurement = withBaseline();
      measurement.compiler.entries[key].workload[name] = 'changed';
      expect(() => assessPerformance(measurement)).toThrow('mismatch');
    },
  );

  it.each([undefined, null, -1, NaN, Infinity, '180'])(
    'rejects invalid measured/stored RSS %s',
    (value) => {
      const measurement = withBaseline();
      measurement.metrics.workflowPeakRssMb = value;
      expect(() => assessPerformance(measurement)).toThrow();
      const stored = withBaseline();
      stored.compiler.entries[key].metrics.workflowPeakRssMb = value;
      expect(() => assessPerformance(stored)).toThrow('Invalid stored');
    },
  );

  it('rejects corrupt baseline envelopes, incomplete entries and fingerprints', () => {
    for (const change of [
      (value) => {
        value.compiler.version = 2;
      },
      (value) => {
        value.legacy.seed = 'different';
      },
      (value) => {
        value.compiler.entries = null;
      },
      (value) => {
        value.compiler.entries[key] = null;
      },
      (value) => {
        delete value.legacy.entries[key].metrics.auditAppendP99Ms;
      },
      (value) => {
        value.workflow.sourceSha256 = '';
      },
      (value) => {
        value.workflow.compilerVersion = '';
      },
      (value) => {
        value.workflow.scenarios = 59;
      },
      (value) => {
        value.workflow.trialPeakRssMb = [180];
      },
      (value) => {
        value.workflow.trialPeakRssMb = [180, 500, 180];
      },
    ]) {
      const measurement = withBaseline();
      change(measurement);
      expect(() => assessPerformance(measurement)).toThrow();
    }
  });

  it('aggregates three peaks by maximum and rejects incompatible/invalid trials', () => {
    const trials = [178, 181, 179].map((peakRssMb) => ({ ...input().workflow, peakRssMb }));
    expect(aggregateWorkflows(trials).peakRssMb).toBe(181);
    expect(aggregateWorkflows(trials).trialPeakRssMb).toEqual([178, 181, 179]);
    expect(() => aggregateWorkflows(trials.slice(1))).toThrow('three');
    trials[1].sourceSha256 = 'c'.repeat(64);
    expect(() => aggregateWorkflows(trials)).toThrow('mismatch');
    trials[1].sourceSha256 = trials[0].sourceSha256;
    trials[1].peakRssMb = NaN;
    expect(() => aggregateWorkflows(trials)).toThrow('Invalid');
  });

  // GitHub Linux, 2026-12-01: one attempt stalled on the runner's disk (p99 9.4 ms,
  // single writes of 200 ms); the same code measured 1.24 ms a minute later.
  it('re-runs a missed audit attempt once and scores the fastest', () => {
    expect(auditMaxAttempts).toBe(2);
    const missed = assessPerformance(input({ auditAppendP99Ms: 9.4 }));
    expect(auditFailed(missed)).toBe(true);
    expect(auditFailed(assessPerformance(input({ workflowPeakRssMb: 600 })))).toBe(false);

    const chosen = chooseAuditAttempt([
      { p99Ms: 9.4, run: 1 },
      { p99Ms: 1.24, run: 2 },
    ]);
    expect(chosen).toMatchObject({ p99Ms: 1.24, run: 2, attemptP99Ms: [9.4, 1.24] });
    expect(auditFailed(assessPerformance(input({ auditAppendP99Ms: chosen.p99Ms })))).toBe(false);

    const both = chooseAuditAttempt([{ p99Ms: 9.4 }, { p99Ms: 5.76 }]);
    expect(auditFailed(assessPerformance(input({ auditAppendP99Ms: both.p99Ms })))).toBe(true);

    expect(() => chooseAuditAttempt([])).toThrow('At least one');
    expect(() => chooseAuditAttempt([{ p99Ms: NaN }])).toThrow('Invalid');
  });
});
