import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { loadQairaConfig } from '../../src/config-loader.js';

let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'qaira-config-loader-'));
  mkdirSync(path.join(cwd, '.qaira', 'profiles'), { recursive: true });
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('loadQairaConfig', () => {
  it('resolves all discovered layers in deterministic precedence order', () => {
    const organization = path.join(cwd, 'organization.yaml');
    writeFileSync(organization, 'version: 1\nmode: FULL\napp:\n  baseUrl: https://org.example\n');
    writeFileSync(
      path.join(cwd, '.qaira', 'config.yaml'),
      'version: 1\napp:\n  baseUrl: https://repo.example\n',
    );
    writeFileSync(
      path.join(cwd, '.qaira', 'profiles', 'ci.yaml'),
      'mode: LITE\napp:\n  baseUrl: https://profile.example\n',
    );

    const loaded = loadQairaConfig(cwd, {
      organizationConfigPath: organization,
      profile: 'ci',
      env: {
        QAIRA_CONFIG_OVERRIDES: JSON.stringify({ app: { baseUrl: 'https://env.example' } }),
      },
      cliOverrides: { mode: 'TRUST' },
    });

    expect(loaded.valid).toBe(true);
    expect(loaded.config?.mode).toBe('TRUST');
    expect(loaded.config?.app?.baseUrl).toBe('https://env.example');
    expect(loaded.explanations).toContainEqual(
      expect.objectContaining({ path: 'mode', layer: 'cli', source: 'CLI flags' }),
    );
    expect(loaded.explanations).toContainEqual(
      expect.objectContaining({ path: 'app.baseUrl', layer: 'environment' }),
    );
    expect(loaded.layers.map((layer) => layer.kind)).toEqual([
      'organization',
      'repository',
      'profile',
      'environment',
      'cli',
    ]);
  });

  it('lets an explicit config file override the default repository file', () => {
    writeFileSync(path.join(cwd, '.qaira', 'config.yaml'), 'version: 1\nmode: LITE\n');
    writeFileSync(path.join(cwd, 'alternate.yaml'), 'mode: FULL\n');

    const loaded = loadQairaConfig(cwd, { configPath: 'alternate.yaml', env: {} });

    expect(loaded.valid).toBe(true);
    expect(loaded.config?.mode).toBe('FULL');
    expect(loaded.explanations).toContainEqual(
      expect.objectContaining({ path: 'mode', layer: 'repository', source: 'alternate.yaml' }),
    );
  });

  it('reports a missing selected profile without reading outside the profile directory', () => {
    const missing = loadQairaConfig(cwd, { profile: 'missing', env: {} });
    expect(missing.valid).toBe(false);
    expect(missing.diagnostics).toContainEqual(
      expect.objectContaining({ kind: 'invalid', path: 'profile', layer: 'profile' }),
    );

    const traversal = loadQairaConfig(cwd, { profile: '../secret', env: {} });
    expect(traversal.valid).toBe(false);
    expect(traversal.diagnostics).toContainEqual(
      expect.objectContaining({ kind: 'invalid', path: 'profile' }),
    );
  });

  it('reports malformed environment JSON without exposing its value', () => {
    const loaded = loadQairaConfig(cwd, {
      env: { QAIRA_CONFIG_OVERRIDES: '{not-json' },
    });

    expect(loaded.valid).toBe(false);
    const diagnostic = loaded.diagnostics.find(
      (entry) => entry.source === 'QAIRA_CONFIG_OVERRIDES',
    );
    expect(diagnostic?.message).not.toContain('{not-json');
  });

  it('maps deprecated test and paths keys without mutating the source file', () => {
    const configPath = path.join(cwd, '.qaira', 'config.yaml');
    const source =
      'version: 1\npaths:\n  testDir: legacy-tests\ntest:\n  domainSensitivity: regulated\n';
    writeFileSync(configPath, source);

    const loaded = loadQairaConfig(cwd, { env: {} });

    expect(loaded.valid).toBe(true);
    expect(loaded.config?.testing.testDir).toBe('legacy-tests');
    expect(loaded.config?.testing.domainSensitivity).toBe('regulated');
    expect(loaded.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'deprecated', path: 'paths.testDir' }),
        expect.objectContaining({ kind: 'deprecated', path: 'test.domainSensitivity' }),
      ]),
    );
    expect(readFileSync(configPath, 'utf-8')).toBe(source);
  });
});

describe('loadQairaConfig refuses TRUST from project config', () => {
  it('ignores mode: TRUST in .qaira/config.yaml and falls back to LITE with a warning', () => {
    writeFileSync(path.join(cwd, '.qaira', 'config.yaml'), 'version: 1\nmode: TRUST\n');
    const loaded = loadQairaConfig(cwd, { env: {} });
    expect(loaded.config?.mode).toBe('LITE');
    expect(loaded.explanations).toContainEqual(
      expect.objectContaining({ path: 'mode', value: 'LITE', layer: 'defaults' }),
    );
    expect(loaded.diagnostics).toContainEqual(
      expect.objectContaining({
        kind: 'ignored',
        severity: 'warning',
        path: 'mode',
        layer: 'repository',
      }),
    );
  });

  it('ignores TRUST from a profile file but keeps a mode the user set elsewhere', () => {
    const organization = path.join(cwd, 'organization.yaml');
    writeFileSync(organization, 'version: 1\nmode: FULL\n');
    writeFileSync(path.join(cwd, '.qaira', 'profiles', 'ci.yaml'), 'mode: TRUST\n');
    const loaded = loadQairaConfig(cwd, {
      organizationConfigPath: organization,
      profile: 'ci',
      env: {},
    });
    expect(loaded.config?.mode).toBe('FULL');
    expect(loaded.explanations).toContainEqual(
      expect.objectContaining({ path: 'mode', value: 'FULL', layer: 'organization' }),
    );
  });

  it.each([
    ['the CLI', { cliOverrides: { mode: 'TRUST' } }],
    [
      'QAIRA_CONFIG_OVERRIDES',
      { env: { QAIRA_CONFIG_OVERRIDES: JSON.stringify({ mode: 'TRUST' }) } },
    ],
  ])('accepts TRUST from %s', (_source, selection) => {
    writeFileSync(path.join(cwd, '.qaira', 'config.yaml'), 'version: 1\nmode: TRUST\n');
    const loaded = loadQairaConfig(cwd, { env: {}, ...selection });
    expect(loaded.config?.mode).toBe('TRUST');
    expect(loaded.diagnostics.some((d) => d.path === 'mode' && d.kind === 'ignored')).toBe(false);
  });
});
