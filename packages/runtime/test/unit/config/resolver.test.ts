import { describe, expect, it } from 'vitest';
import { resolveConfigLayers } from '../../../src/config/resolver.js';

describe('resolveConfigLayers', () => {
  it('resolves every layer in deterministic precedence order and records provenance', () => {
    const result = resolveConfigLayers([
      { kind: 'cli', source: '--mode', value: { mode: 'TRUST' } },
      { kind: 'repository', source: '.qaira/config.yaml', value: { mode: 'LITE' } },
      { kind: 'organization', source: 'organization.yaml', value: { mode: 'FULL' } },
      { kind: 'profile', source: 'profile:ci', value: { testing: { testDir: 'ci-tests' } } },
      {
        kind: 'environment',
        source: 'QAIRA_CONFIG_OVERRIDES',
        value: { testing: { testDir: 'env-tests' } },
      },
    ]);

    expect(result.valid).toBe(true);
    expect(result.config?.mode).toBe('TRUST');
    expect(result.config?.testing.testDir).toBe('env-tests');
    expect(result.explanations.find((entry) => entry.path === 'mode')).toMatchObject({
      layer: 'cli',
      source: '--mode',
    });
    expect(result.explanations.find((entry) => entry.path === 'testing.testDir')).toMatchObject({
      layer: 'environment',
      source: 'QAIRA_CONFIG_OVERRIDES',
    });
    expect(result.explanations.find((entry) => entry.path === 'llm.provider')).toMatchObject({
      layer: 'defaults',
      source: 'Qaira defaults',
    });
  });

  it('reports nested unknown fields, ignored compatibility fields, and conflicts', () => {
    const result = resolveConfigLayers([
      {
        kind: 'repository',
        source: '.qaira/config.yaml',
        value: {
          version: 1,
          llm: {
            model: 'claude-sonnet-4-6',
            models: { tier1: 'custom-tier-model' },
            typo: true,
          },
          telemetry: { enabled: true },
          visual: { viewports: [{ name: 'desktop', width: 1280, height: 800, extra: true }] },
        },
      },
    ]);

    expect(result.valid).toBe(true);
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'unknown', path: 'llm.typo' }),
        expect.objectContaining({ kind: 'unknown', path: 'visual.viewports[0].extra' }),
        expect.objectContaining({ kind: 'ignored', path: 'llm.models' }),
        expect.objectContaining({ kind: 'deprecated', path: 'telemetry' }),
        expect.objectContaining({ kind: 'conflict', path: 'llm' }),
      ]),
    );
    expect(result.config).not.toHaveProperty('llm.typo');
  });

  it('returns schema errors without resolved values or explanations', () => {
    const result = resolveConfigLayers([
      { kind: 'repository', source: '.qaira/config.yaml', value: { version: 1, mode: 'TURBO' } },
    ]);

    expect(result.valid).toBe(false);
    expect(result.config).toBeUndefined();
    expect(result.explanations).toEqual([]);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ kind: 'invalid', severity: 'error', path: 'mode' }),
    );
  });

  it('does not warn for compatibility defaults serialized by qaira init', () => {
    const result = resolveConfigLayers([
      {
        kind: 'repository',
        source: '.qaira/config.yaml',
        value: {
          version: 1,
          llm: {
            models: {
              tier1: 'claude-sonnet-4-6',
              tier2: 'claude-sonnet-4-6',
              tier3: 'claude-sonnet-4-6',
            },
          },
        },
      },
    ]);

    expect(result.valid).toBe(true);
    expect(result.diagnostics).toEqual([]);
  });
});

// Defect 9f: telemetry was removed. A block left by an older `qaira init` is
// reported as removed (with how to delete it), never as an unknown key.
describe('resolveConfigLayers — removed telemetry setting', () => {
  it('reports a leftover default telemetry block as deprecated, not unknown', () => {
    const result = resolveConfigLayers([
      {
        kind: 'project',
        source: '.qaira/config.yaml',
        value: {
          version: 1,
          telemetry: { enabled: false, endpoint: 'https://telemetry.qaira.dev/v1' },
        },
      },
    ]);
    expect(result.valid).toBe(true);
    expect(result.diagnostics).toEqual([
      expect.objectContaining({ kind: 'deprecated', path: 'telemetry', severity: 'warning' }),
    ]);
    expect(result.diagnostics[0]?.message).toMatch(/qaira config migrate --write/);
  });
});
