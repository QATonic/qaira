/**
 * Batch-1 audit fixes — exit-code correctness + silent-failure guards.
 *
 * These are pure-function / boundary tests for:
 *   - run.ts   exitCodeForOutcome  (mixed → SUCCESS, cost-cap → USER_ERROR)
 *   - test.ts  exitCodeForStatus   (--run outcome governs exit; cost-cap)
 *   - init.ts  invalid --mode      → clean USER_ERROR (not INTERNAL)
 *   - config   unknown/typo'd key  → USER_ERROR (not silently stripped)
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { exitCodeForOutcome } from '../../../src/commands/run.js';
import { exitCodeForStatus } from '../../../src/commands/test.js';
import { runInit } from '../../../src/commands/init.js';
import { runConfig } from '../../../src/commands/config.js';
import { ExitCode } from '../../../src/exit-codes.js';

describe('run.ts exitCodeForOutcome (Batch 1)', () => {
  it('maps a clean run to SUCCESS', () => {
    expect(exitCodeForOutcome('succeeded', 'passed', null)).toBe(ExitCode.SUCCESS);
    expect(exitCodeForOutcome('succeeded', 'flaky', null)).toBe(ExitCode.SUCCESS);
  });

  it('maps `mixed` (passed + skipped, ZERO failures) to SUCCESS, not USER_ERROR', () => {
    // Regression: a run with passes + skips but no failures used to exit 1.
    expect(exitCodeForOutcome('succeeded', 'mixed', null)).toBe(ExitCode.SUCCESS);
  });

  it('still maps a genuinely failed run to TESTS_FAILED', () => {
    expect(exitCodeForOutcome('succeeded', 'failed', null)).toBe(ExitCode.TESTS_FAILED);
  });

  it('maps a Playwright start failure (errored) to TOOL_ERROR', () => {
    expect(exitCodeForOutcome('succeeded', 'errored', null)).toBe(ExitCode.TOOL_ERROR);
  });

  it('maps a cost-cap abort to USER_ERROR, not INTERNAL', () => {
    expect(
      exitCodeForOutcome('failed', undefined, 'qaira.workflow.cost_cap_exceeded: too many calls'),
    ).toBe(ExitCode.USER_ERROR);
  });

  it('still maps a classify failure to LLM_ERROR and other failures to INTERNAL', () => {
    expect(exitCodeForOutcome('failed', undefined, 'classify.result failed')).toBe(
      ExitCode.LLM_ERROR,
    );
    expect(exitCodeForOutcome('failed', undefined, 'some unexpected bug')).toBe(ExitCode.INTERNAL);
  });
});

describe('test.ts exitCodeForStatus (Batch 1)', () => {
  it('succeeded with NO run summary → SUCCESS (generate-only)', () => {
    expect(exitCodeForStatus('succeeded', null)).toBe(ExitCode.SUCCESS);
  });

  it('succeeded but --run tests FAILED → TESTS_FAILED (not 0)', () => {
    // The headline bug: `qaira test --run` used to exit 0 on failing tests.
    expect(
      exitCodeForStatus('succeeded', null, {
        runStatus: 'failed',
        passedCount: 1,
        failedCount: 2,
        flakyCount: 0,
        skippedCount: 0,
      }),
    ).toBe(ExitCode.TESTS_FAILED);
  });

  it('succeeded and --run all passed → SUCCESS', () => {
    expect(
      exitCodeForStatus('succeeded', null, {
        runStatus: 'passed',
        passedCount: 3,
        failedCount: 0,
        flakyCount: 0,
        skippedCount: 0,
      }),
    ).toBe(ExitCode.SUCCESS);
  });

  it('succeeded and --run mixed (passed+skipped, zero failures) → SUCCESS', () => {
    expect(
      exitCodeForStatus('succeeded', null, {
        runStatus: 'mixed',
        passedCount: 2,
        failedCount: 0,
        flakyCount: 0,
        skippedCount: 1,
      }),
    ).toBe(ExitCode.SUCCESS);
  });

  it('succeeded and --run errored → TOOL_ERROR', () => {
    expect(
      exitCodeForStatus('succeeded', null, {
        runStatus: 'errored',
        passedCount: 0,
        failedCount: 0,
        flakyCount: 0,
        skippedCount: 0,
      }),
    ).toBe(ExitCode.TOOL_ERROR);
  });

  it('failed with a cost-cap reason → USER_ERROR (not INTERNAL)', () => {
    expect(exitCodeForStatus('failed', 'qaira.workflow.cost_cap_exceeded')).toBe(
      ExitCode.USER_ERROR,
    );
  });
});

describe('init invalid --mode (Batch 1)', () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-init-mode-'));
  });
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('rejects an invalid mode as a clean USER_ERROR, not INTERNAL', () => {
    const res = runInit({
      cwd: tmpDir,
      nonInteractive: true,
      force: true,
      // deliberately invalid — cast through unknown to bypass the type.
      mode: 'TURBO' as unknown as 'LITE',
    });
    expect(res.exitCode).toBe(ExitCode.USER_ERROR);
    expect(res.error?.code).toBe('qaira.init.invalid_mode');
    // It must NOT have written a config for a bad mode.
    expect(existsSync(path.join(tmpDir, '.qaira', 'config.yaml'))).toBe(false);
  });

  it('accepts a valid mode', () => {
    const res = runInit({ cwd: tmpDir, nonInteractive: true, force: true, mode: 'FULL' });
    expect(res.exitCode).toBe(ExitCode.SUCCESS);
  });
});

describe('config set unknown key (Batch 1)', () => {
  let tmpDir: string;
  beforeEach(() => {
    tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-config-key-'));
    runInit({ cwd: tmpDir, nonInteractive: true, force: true });
  });
  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('rejects a typo’d top-level key instead of silently stripping it', async () => {
    const res = await runConfig({ cwd: tmpDir, verb: 'set', key: 'mdoe', value: 'TRUST' });
    expect(res.exitCode).toBe(ExitCode.USER_ERROR);
    expect(res.error?.code).toBe('qaira.config.unknown_key');
  });

  it('rejects a typo’d nested key', async () => {
    const res = await runConfig({
      cwd: tmpDir,
      verb: 'set',
      key: 'llm.maxLlmCallsPerWorkflowX',
      value: '20',
    });
    expect(res.exitCode).toBe(ExitCode.USER_ERROR);
    expect(res.error?.code).toBe('qaira.config.unknown_key');
  });

  it('accepts a known nested key', async () => {
    const res = await runConfig({
      cwd: tmpDir,
      verb: 'set',
      key: 'llm.maxLlmCallsPerWorkflow',
      value: '20',
    });
    expect(res.exitCode).toBe(ExitCode.SUCCESS);
  });
});
