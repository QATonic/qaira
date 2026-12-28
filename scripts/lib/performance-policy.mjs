// Baseline policy is separate from measurement so failure boundaries can be tested offline.
export const seed = 'qaira-perf-v1';
export const compilerWorkload = Object.freeze({
  id: 'compiler-workflow-v1',
  seed,
  validationProfile: 'playwright-strict-v1',
  requirements: 30,
  scenarios: 60,
  generatedBytes: 91_377,
  samples: 3,
  aggregation: 'max',
});
export const budgets = Object.freeze({
  cliAttributableMs: 200,
  auditAppendP99Ms: 5,
  workflowPeakRssMb: 500,
});
const noiseFloors = { cliAttributableMs: 25, auditAppendP99Ms: 0.25, workflowPeakRssMb: 10 };
const labels = {
  cliAttributableMs: 'CLI cold start',
  auditAppendP99Ms: 'Audit append p99',
  workflowPeakRssMb: 'Workflow peak RSS',
};

export function round(value) {
  return Math.round(value * 100) / 100;
}

function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid ${label}`);
  }
}

function metric(value, label, allowZero = false) {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    (allowZero ? value < 0 : value <= 0)
  ) {
    throw new Error(
      `Invalid ${label}: expected a finite ${allowZero ? 'non-negative' : 'positive'} number`,
    );
  }
}

function percentile(values, fraction) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}

/** Preserve the distribution needed to diagnose noisy hosted-runner latency. */
export function summarizeLatencySamples(values, budget) {
  if (!Array.isArray(values) || values.length === 0) {
    throw new Error('Expected at least one latency sample');
  }
  metric(budget, 'latency budget');
  for (const value of values) metric(value, 'latency sample', true);
  return {
    p50Ms: percentile(values, 0.5),
    p95Ms: percentile(values, 0.95),
    p99Ms: percentile(values, 0.99),
    maxMs: Math.max(...values),
    overBudgetCount: values.filter((value) => value >= budget).length,
  };
}

function envelope(value, label) {
  object(value, label);
  if (value.version !== 1 || value.seed !== seed)
    throw new Error(`Unsupported ${label} version/seed`);
  object(value.entries, `${label} entries`);
}

function sameProfile(actual, expected, label) {
  object(actual, label);
  for (const [name, value] of Object.entries(expected)) {
    if (actual[name] !== value) throw new Error(`${label} mismatch: ${name}`);
  }
}

export function emptyCompilerBaselines() {
  return { version: 1, seed, workload: { ...compilerWorkload }, entries: {} };
}

export function workflowFingerprint(workflow) {
  sameProfile(workflow, compilerWorkload, 'Compiler workload');
  for (const name of ['sourceSha256', 'declarationsSha256']) {
    if (typeof workflow[name] !== 'string' || !/^[a-f0-9]{64}$/.test(workflow[name])) {
      throw new Error(`Invalid compiler workload ${name}`);
    }
  }
  if (typeof workflow.compilerVersion !== 'string' || !workflow.compilerVersion.trim()) {
    throw new Error('Missing measured compiler version');
  }
  // Compiler upgrades remain comparable; they do not automatically reset relative limits.
  return {
    ...compilerWorkload,
    sourceSha256: workflow.sourceSha256,
    declarationsSha256: workflow.declarationsSha256,
  };
}

/** Combine independent processes without hiding a high-RSS trial behind a median. */
export function aggregateWorkflows(trials) {
  if (trials.length !== compilerWorkload.samples) throw new Error('Expected three workflow trials');
  const fingerprint = workflowFingerprint({
    ...trials[0],
    samples: trials.length,
    aggregation: 'max',
  });
  for (const trial of trials) {
    sameProfile(
      { ...trial, samples: trials.length, aggregation: 'max' },
      fingerprint,
      'Workflow trial',
    );
    if (trial.compilerVersion !== trials[0].compilerVersion)
      throw new Error('Compiler changed between trials');
    metric(trial.peakRssMb, 'workflow peak RSS');
  }
  return {
    ...trials[0],
    ...fingerprint,
    trialPeakRssMb: trials.map((trial) => trial.peakRssMb),
    peakRssMb: Math.max(...trials.map((trial) => trial.peakRssMb)),
  };
}

/** Evaluate all gates, including during baseline registration. Never mutate stored evidence. */
export function assessPerformance({ legacy, compiler, key, metrics, workflow }) {
  envelope(legacy, 'legacy baseline');
  envelope(compiler, 'compiler baseline');
  sameProfile(compiler.workload, compilerWorkload, 'Stored workload');
  const fingerprint = workflowFingerprint(workflow);
  if (
    !Array.isArray(workflow.trialPeakRssMb) ||
    workflow.trialPeakRssMb.length !== compilerWorkload.samples
  ) {
    throw new Error('Missing workflow trial measurements');
  }
  for (const value of workflow.trialPeakRssMb) metric(value, 'workflow trial peak RSS');
  if (metrics.workflowPeakRssMb !== Math.max(...workflow.trialPeakRssMb)) {
    throw new Error('Workflow metric must equal the maximum measured peak RSS');
  }
  const relative = {};
  if (Object.hasOwn(legacy.entries, key)) {
    const entry = legacy.entries[key];
    object(entry?.metrics, 'legacy metrics');
    for (const name of ['cliAttributableMs', 'auditAppendP99Ms']) {
      metric(entry.metrics[name], `stored ${name}`, name === 'cliAttributableMs');
      relative[name] = entry.metrics[name];
    }
    // The pre-compilation memory sample stays historical, not a comparison for this workload.
  }
  if (Object.hasOwn(compiler.entries, key)) {
    const entry = compiler.entries[key];
    sameProfile(entry?.workload, fingerprint, 'Stored compiler fingerprint');
    metric(entry.metrics?.workflowPeakRssMb, 'stored workflow peak RSS');
    relative.workflowPeakRssMb = entry.metrics.workflowPeakRssMb;
  }
  const failures = [];
  const warnings = [];
  for (const [name, budget] of Object.entries(budgets)) {
    const actual = metrics[name];
    metric(actual, name, name === 'cliAttributableMs');
    if (actual >= budget)
      failures.push(`${labels[name]} ${round(actual)} exceeds the < ${budget} absolute budget`);
    const baseline = relative[name];
    if (baseline === undefined || actual - baseline < noiseFloors[name]) continue;
    const ratio = actual / baseline;
    const message = `${labels[name]} regressed ${round((ratio - 1) * 100)}% from baseline ${round(baseline)}`;
    if (ratio >= 1.5) failures.push(message);
    else if (ratio >= 1.3) warnings.push(message);
  }
  return {
    failures,
    warnings,
    relativeBaselines: relative,
    missingBaselines: Object.keys(budgets).filter((name) => relative[name] === undefined),
  };
}

/** How many audit benchmark attempts may run before an audit miss fails the gate. */
export const auditMaxAttempts = 2;

/** True when an assessment failed on the audit-append metric (absolute or relative). */
export function auditFailed(assessment) {
  return assessment.failures.some((failure) => failure.startsWith(labels.auditAppendP99Ms));
}

/**
 * The audit attempt the gate scores: the fastest p99. Each append waits for an
 * fsync (synchronous=FULL), so a shared CI runner's disk can stall one attempt
 * (single writes of 100-200 ms on GitHub Linux, 2026-12-01). The gate re-runs a
 * missed attempt once, and fails only when both miss; the budget is unchanged.
 */
export function chooseAuditAttempt(attempts) {
  if (!Array.isArray(attempts) || attempts.length === 0) {
    throw new Error('At least one audit attempt is required');
  }
  for (const attempt of attempts) metric(attempt?.p99Ms, 'audit attempt p99');
  const best = attempts.reduce((a, b) => (b.p99Ms < a.p99Ms ? b : a));
  return { ...best, attemptP99Ms: attempts.map((attempt) => attempt.p99Ms) };
}

/** Register only a new compiler/host entry. Existing entries require a reviewed manual change. */
export function registerCompilerBaseline(input, metadata) {
  const assessment = assessPerformance(input);
  if (assessment.failures.length > 0)
    throw new Error(`Cannot record failing performance: ${assessment.failures.join('; ')}`);
  if (Object.hasOwn(input.compiler.entries, input.key))
    throw new Error(`Compiler baseline already exists for ${input.key}; refusing to overwrite`);
  const { workflow } = input;
  return {
    ...input.compiler,
    entries: {
      ...input.compiler.entries,
      [input.key]: {
        ...metadata,
        compilerVersion: workflow.compilerVersion,
        workload: workflowFingerprint(workflow),
        trialPeakRssMb: [...workflow.trialPeakRssMb],
        metrics: { workflowPeakRssMb: input.metrics.workflowPeakRssMb },
      },
    },
  };
}
