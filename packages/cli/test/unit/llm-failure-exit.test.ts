/**
 * Live test H1: a model-call timeout ended `qaira test` with exit 5
 * (internal) and "Request was aborted.". Provider-side failures — timeouts,
 * rate limits, overload, no connection — are LLM errors (exit 4).
 */
import { describe, expect, it } from 'vitest';
import { exitCodeForOutcome } from '../../src/commands/run.js';
import { exitCodeForStatus } from '../../src/commands/test.js';
import { ExitCode } from '../../src/exit-codes.js';
import { isLlmFailure } from '../../src/llm-errors.js';

const TIMEOUT =
  'Model call for write.web timed out: no response for 120 s. Retry, or raise QAIRA_LLM_TIMEOUT_MS (milliseconds).';

describe('isLlmFailure', () => {
  it('recognises provider-side failures by code or wording', () => {
    expect(isLlmFailure({ code: 'qaira.llm.timeout', message: 'x' })).toBe(true);
    expect(isLlmFailure(TIMEOUT)).toBe(true);
    expect(isLlmFailure('429 {"type":"error","error":{"type":"rate_limit_error"}}')).toBe(true);
    expect(isLlmFailure('529 {"type":"error","error":{"type":"overloaded_error"}}')).toBe(true);
    expect(isLlmFailure('Connection error.')).toBe(true);
    expect(
      isLlmFailure('API key rejected by Anthropic (401). Check or rotate ANTHROPIC_API_KEY.'),
    ).toBe(true);
  });

  it('does not claim unrelated failures', () => {
    expect(isLlmFailure('some unexpected bug')).toBe(false);
    expect(isLlmFailure('Playwright timed out waiting for locator')).toBe(false);
    expect(isLlmFailure(null)).toBe(false);
  });
});

describe('exit codes for a model-call timeout', () => {
  it('qaira test exits 4', () => {
    expect(exitCodeForStatus('failed', TIMEOUT)).toBe(ExitCode.LLM_ERROR);
  });
  it('qaira run exits 4', () => {
    expect(exitCodeForOutcome('failed', undefined, TIMEOUT)).toBe(ExitCode.LLM_ERROR);
  });
});

// Live test H5: a cost-cap stop exited 5 (internal) because the "call cap"
// and "Pre-flight cost-cap" reasons did not match the cost-cap check.
describe('exit codes for a cost-cap stop', () => {
  const reasons = [
    'qaira.workflow.cost_cap_exceeded: Stopped at the LLM call cap: 20 of 20 calls used. Raise llm.maxLlmCallsPerWorkflow in .qaira/config.yaml, or use `--scope minimal` for a cheaper workflow.',
    'qaira.workflow.cost_cap_exceeded: Stopped at the cost cap: $0.98 of $1.00 spent; write.web (~$0.20) would pass it. Raise llm.costAlertThresholdUsdCents in .qaira/config.yaml, or use `--scope minimal` for a cheaper workflow.',
  ];
  it('qaira test and qaira run exit 1', () => {
    for (const reason of reasons) {
      expect(exitCodeForStatus('failed', reason)).toBe(ExitCode.USER_ERROR);
      expect(exitCodeForOutcome('failed', undefined, reason)).toBe(ExitCode.USER_ERROR);
    }
  });
});

// Live test: a gate rejected under gates.autoExpireOnTimeout=auto_reject
// exited 5 and the progress line said "blocked".
describe('a rejected gate', () => {
  it('exits 1', () => {
    expect(
      exitCodeForStatus(
        'failed',
        'qaira.orchestrator.gate_rejected: gate writing_review rejected: non-interactive auto_reject',
      ),
    ).toBe(ExitCode.USER_ERROR);
  });
});

describe('qaira test "x" (live test: exit 5)', () => {
  it('is a usage error before any workflow starts', async () => {
    const { runTest } = await import('../../src/commands/test.js');
    const r = await runTest({ description: 'x', cwd: '.' });
    expect(r.exitCode).toBe(ExitCode.USER_ERROR);
    expect(r.error?.code).toBe('qaira.test.description_too_short');
  });
});
