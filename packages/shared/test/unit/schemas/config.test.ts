import { describe, expect, it } from 'vitest';
import { QairaConfig } from '../../../src/schemas/config.js';

describe('QairaConfig defaults', () => {
  it('produces a complete config from just { version: 1 }', () => {
    const c = QairaConfig.parse({ version: 1 });
    expect(c.mode).toBe('LITE');
    expect(c.llm.provider).toBe('anthropic');
    expect(c.llm.apiKeyEnv).toBeUndefined(); // factory picks the provider's var
    expect(c.llm.model).toBeUndefined(); // factory resolves the provider default
    expect(c.llm.models.tier1).toBe('claude-sonnet-5-5');
    expect(c.llm.models.tier2).toBe('claude-sonnet-5-5');
    expect(c.llm.models.tier3).toBe('claude-sonnet-5-5');
    expect(c.llm.maxLlmCallsPerWorkflow).toBe(20);
    expect(c.llm.costAlertThresholdUsdCents).toBe(100);
    expect(c.testing.framework).toBe('playwright');
    expect(c.testing.testDir).toBe('tests');
    expect(c.testing.locatorPreference).toEqual(['data-testid', 'role', 'text']);
    expect(c.testing.pomMode).toBe('auto');
    expect(c.testing.testIdAttribute).toBe('data-testid');
    // 0.5 DOM grounding: on by default with a tight capture timeout.
    expect(c.testing.groundLocators).toBe(true);
    expect(c.testing.groundCaptureTimeoutMs).toBe(60000);
    expect(c.testing.groundMaxPages).toBe(5);
    expect(c.visual.viewports).toHaveLength(2);
    expect(c.visual.diffThresholdPercent).toBe(0.1);
    expect(c.gates.timeouts.reviewMs).toBe(300000);
    expect(c.gates.autoExpireOnTimeout).toBe('abort');
    expect(c.defects.target).toBe('stdout');
    // Defect 9f: no telemetry setting until telemetry exists.
    expect('telemetry' in c).toBe(false);
    expect(c.evidence.signing).toEqual({
      enabled: false,
      privateKeyEnv: 'QAIRA_EVIDENCE_SIGNING_PRIVATE_KEY',
      publicKeyEnv: 'QAIRA_EVIDENCE_SIGNING_PUBLIC_KEY',
    });
  });

  it('rejects autoExpireOnTimeout legacy boolean form', () => {
    expect(() =>
      QairaConfig.parse({ version: 1, gates: { autoExpireOnTimeout: false } }),
    ).toThrow();
    expect(() => QairaConfig.parse({ version: 1, gates: { autoExpireOnTimeout: true } })).toThrow();
  });

  it('accepts all three autoExpireOnTimeout values', () => {
    for (const v of ['abort', 'auto_approve', 'auto_reject'] as const) {
      const c = QairaConfig.parse({ version: 1, gates: { autoExpireOnTimeout: v } });
      expect(c.gates.autoExpireOnTimeout).toBe(v);
    }
  });

  it('rejects unknown mode', () => {
    expect(() => QairaConfig.parse({ version: 1, mode: 'YOLO' })).toThrow();
  });

  it('accepts app.baseUrl (read by run/snapshot/fix/test)', () => {
    const c = QairaConfig.parse({ version: 1, app: { baseUrl: 'https://staging.example.com' } });
    expect(c.app.baseUrl).toBe('https://staging.example.com');
  });

  it('leaves app undefined when unset (no empty `app: {}` stub in init output)', () => {
    expect(QairaConfig.parse({ version: 1 }).app).toBeUndefined();
    expect(() => QairaConfig.parse({ version: 1, app: { baseUrl: 'not a url' } })).toThrow();
  });

  it('accepts provider: openai and an explicit model override', () => {
    const c = QairaConfig.parse({ version: 1, llm: { provider: 'openai', model: 'gpt-4o' } });
    expect(c.llm.provider).toBe('openai');
    expect(c.llm.model).toBe('gpt-4o');
  });

  it('rejects an unknown llm provider', () => {
    expect(() => QairaConfig.parse({ version: 1, llm: { provider: 'cohere' } })).toThrow();
  });

  it('rejects version other than literal 1', () => {
    expect(() => QairaConfig.parse({ version: 2 })).toThrow();
  });

  it('accepts evidence signing environment references but never plaintext keys', () => {
    const c = QairaConfig.parse({
      version: 1,
      evidence: {
        signing: {
          enabled: true,
          privateKeyEnv: 'ACME_SIGNING_PRIVATE_KEY',
          publicKeyEnv: 'ACME_SIGNING_PUBLIC_KEY',
          keyId: 'acme-release-2026',
        },
      },
    });
    expect(c.evidence.signing).toMatchObject({
      enabled: true,
      privateKeyEnv: 'ACME_SIGNING_PRIVATE_KEY',
      publicKeyEnv: 'ACME_SIGNING_PUBLIC_KEY',
      keyId: 'acme-release-2026',
    });
    expect(() =>
      QairaConfig.parse({
        version: 1,
        evidence: { signing: { privateKeyEnv: '' } },
      }),
    ).toThrow();
    expect(() =>
      QairaConfig.parse({
        version: 1,
        evidence: { signing: { privateKey: 'plaintext-is-forbidden' } },
      }),
    ).toThrow();
  });

  it('preserves a custom testIdAttribute (e.g. data-test)', () => {
    const c = QairaConfig.parse({ version: 1, testing: { testIdAttribute: 'data-test' } });
    expect(c.testing.testIdAttribute).toBe('data-test');
  });

  it('rejects pomMode out of enum', () => {
    expect(() => QairaConfig.parse({ version: 1, testing: { pomMode: 'maybe' } })).toThrow();
  });

  it('preserves user-supplied viewports', () => {
    const c = QairaConfig.parse({
      version: 1,
      visual: { viewports: [{ name: 'tablet', width: 768, height: 1024 }] },
    });
    expect(c.visual.viewports).toEqual([{ name: 'tablet', width: 768, height: 1024 }]);
  });

  it('rejects a non-positive viewport dimension', () => {
    expect(() =>
      QairaConfig.parse({
        version: 1,
        visual: { viewports: [{ name: 'x', width: 0, height: 100 }] },
      }),
    ).toThrow();
    expect(() =>
      QairaConfig.parse({
        version: 1,
        visual: { viewports: [{ name: 'x', width: -1, height: 100 }] },
      }),
    ).toThrow();
  });

  it('rejects a non-positive cost cap (would silently disable enforcement)', () => {
    expect(() => QairaConfig.parse({ version: 1, llm: { maxLlmCallsPerWorkflow: 0 } })).toThrow();
    expect(() =>
      QairaConfig.parse({ version: 1, llm: { costAlertThresholdUsdCents: -10 } }),
    ).toThrow();
  });
});

describe('QairaConfig — telemetry removed (defect 9f)', () => {
  it('drops a telemetry block from an older config instead of keeping it', () => {
    const c = QairaConfig.parse({
      version: 1,
      telemetry: { enabled: false, endpoint: 'https://telemetry.qaira.dev/v1' },
    });
    expect('telemetry' in c).toBe(false);
  });
});
