import { describe, expect, it } from 'vitest';
import {
  ConfigRow,
  RunRow,
  RunStatus,
  TestResultRow,
  TestResultStatus,
} from '../../../src/schemas/storage-rows.js';

describe('RunStatus', () => {
  it('accepts every status value', () => {
    for (const s of ['running', 'passed', 'failed', 'mixed', 'errored', 'flaky']) {
      expect(RunStatus.parse(s)).toBe(s);
    }
  });

  it('rejects unknown', () => {
    expect(() => RunStatus.parse('cancelled')).toThrow();
  });
});

describe('RunRow', () => {
  const valid = {
    id: '01R',
    workflowId: '01W',
    testPattern: null,
    status: 'running' as const,
    startedAt: '2026-05-02T12:00:00Z',
    artifactsPath: null,
    finishedAt: null,
  };

  it('defaults numeric counters to 0', () => {
    const r = RunRow.parse(valid);
    expect(r.passedCount).toBe(0);
    expect(r.durationMs).toBe(0);
  });

  it('rejects negative counts', () => {
    expect(() => RunRow.parse({ ...valid, passedCount: -1 })).toThrow();
  });

  it('rejects non-int counts', () => {
    expect(() => RunRow.parse({ ...valid, failedCount: 1.5 })).toThrow();
  });

  it('preserves testPattern when supplied', () => {
    expect(RunRow.parse({ ...valid, testPattern: 'tests/auth/*' }).testPattern).toBe(
      'tests/auth/*',
    );
  });
});

describe('TestResultStatus', () => {
  it('accepts every status', () => {
    for (const s of ['passed', 'failed', 'flaky', 'skipped', 'blocked']) {
      expect(TestResultStatus.parse(s)).toBe(s);
    }
  });
});

describe('TestResultRow', () => {
  const valid = {
    id: '01T',
    runId: '01R',
    testName: 'logs in',
    testFile: 'tests/auth/login.spec.ts',
    status: 'passed' as const,
    durationMs: 120,
    errorMessage: null,
    classification: null,
  };

  it('parses with null classification + errorMessage', () => {
    const t = TestResultRow.parse(valid);
    expect(t.classification).toBeNull();
    expect(t.errorMessage).toBeNull();
  });

  it('classification accepts arbitrary unknown payload', () => {
    expect(
      TestResultRow.parse({
        ...valid,
        classification: { category: 'real_failure', confidence: 0.9 },
      }).classification,
    ).toEqual({ category: 'real_failure', confidence: 0.9 });
  });
});

describe('ConfigRow', () => {
  it('accepts a row whose undefined value JSON dropped (zod 4 would require the key)', () => {
    expect(ConfigRow.parse({ key: 'k', updatedAt: 'now' }).value).toBeUndefined();
  });

  it('accepts string, number, object values', () => {
    expect(ConfigRow.parse({ key: 'mode', value: 'TRUST', updatedAt: 'now' }).value).toBe('TRUST');
    expect(ConfigRow.parse({ key: 'k', value: 42, updatedAt: 'now' }).value).toBe(42);
    expect(ConfigRow.parse({ key: 'k', value: { a: 1 }, updatedAt: 'now' }).value).toEqual({
      a: 1,
    });
  });

  it('rejects missing key', () => {
    expect(() => ConfigRow.parse({ value: 1, updatedAt: 'now' })).toThrow();
  });
});
