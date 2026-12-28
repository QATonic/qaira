import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runConfig, type ConfigCommandOptions } from '../../src/commands/config.js';
import type { ConfigDiffReport } from '../../src/config-diff.js';
import { ExitCode } from '../../src/exit-codes.js';

let cwd: string;
let configPath: string;

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'qaira-config-diff-'));
  mkdirSync(path.join(cwd, '.qaira', 'profiles'), { recursive: true });
  configPath = path.join(cwd, '.qaira', 'config.yaml');
  writeFileSync(configPath, 'version: 1\n');
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function diff(options: Partial<ConfigCommandOptions> = {}) {
  return await runConfig({
    cwd,
    verb: 'diff',
    quiet: true,
    configSelection: { env: {} },
    ...options,
  });
}

function profile(name: string, text: string): void {
  writeFileSync(path.join(cwd, '.qaira', 'profiles', `${name}.yaml`), text);
}

describe('configuration diff', () => {
  it('omits equal values even if their origins differ', async () => {
    writeFileSync(configPath, 'version: 1\nmode: LITE\n');
    const result = await diff();
    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    expect(result.value).toMatchObject({
      baseline: { kind: 'defaults' },
      target: { kind: 'resolved' },
      changed: false,
      valuesRedacted: true,
      differences: [],
    });
  });

  it('reports sorted additions and changes with sources but never values', async () => {
    writeFileSync(
      configPath,
      'version: 1\nmode: FULL\napp:\n  baseUrl: https://user:secret@example.test\n',
    );
    const result = await diff();
    expect((result.value as ConfigDiffReport).differences).toEqual([
      {
        path: 'app.baseUrl',
        kind: 'added',
        after: { layer: 'repository', source: '.qaira/config.yaml' },
      },
      {
        path: 'mode',
        kind: 'changed',
        before: { layer: 'defaults', source: 'Qaira defaults' },
        after: { layer: 'repository', source: '.qaira/config.yaml' },
      },
    ]);
    expect(JSON.stringify(result)).not.toMatch(/secret|example\.test|FULL/);
  });

  it('compares profiles in the same context and recognizes removed optional values', async () => {
    profile('local', 'mode: FULL\napp:\n  baseUrl: https://baseline-secret.test\n');
    profile('ci', 'mode: LITE\nllm:\n  model: target-secret\n');
    const result = await diff({
      againstProfile: 'local',
      configSelection: { env: { QAIRA_PROFILE: 'ci' } },
    });
    expect(result.value).toMatchObject({
      baseline: { kind: 'profile', profile: 'local' },
      target: { kind: 'resolved', profile: 'ci' },
    });
    expect((result.value as ConfigDiffReport).differences).toEqual([
      {
        path: 'app.baseUrl',
        kind: 'removed',
        before: { layer: 'profile', source: '.qaira/profiles/local.yaml' },
      },
      {
        path: 'llm.model',
        kind: 'added',
        after: { layer: 'profile', source: '.qaira/profiles/ci.yaml' },
      },
      {
        path: 'mode',
        kind: 'changed',
        before: { layer: 'profile', source: '.qaira/profiles/local.yaml' },
        after: { layer: 'profile', source: '.qaira/profiles/ci.yaml' },
      },
    ]);
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('retains environment and CLI overrides on both sides of profile comparisons', async () => {
    profile('local', 'mode: FULL\nllm:\n  model: local-model\n');
    profile('ci', 'mode: FULL\nllm:\n  model: ci-model\n');
    const result = await diff({
      againstProfile: 'local',
      configSelection: {
        profile: 'ci',
        cliOverrides: { mode: 'LITE' },
        env: { QAIRA_CONFIG_OVERRIDES: '{"llm":{"model":"shared-model"}}' },
      },
    });
    expect(result.value).toMatchObject({ changed: false, differences: [] });
  });

  it('uses every configured layer and maps legacy keys without rewriting files', async () => {
    writeFileSync(path.join(cwd, 'org.yaml'), 'testing:\n  pomMode: off\n');
    writeFileSync(path.join(cwd, 'extra.yaml'), 'llm:\n  provider: openai\n');
    writeFileSync(configPath, 'version: 1\npaths:\n  testDir: private-tests\n');
    profile('ci', 'testing:\n  groundLocators: false\n');
    const before = readdirSync(cwd, { recursive: true })
      .filter((entry) => typeof entry === 'string')
      .sort();
    const original = readFileSync(configPath, 'utf8');
    const result = await diff({
      configSelection: {
        organizationConfigPath: 'org.yaml',
        configPath: 'extra.yaml',
        profile: 'ci',
        cliOverrides: { mode: 'TRUST' },
        env: { QAIRA_CONFIG_OVERRIDES: '{"llm":{"maxRetriesPerSkill":4}}' },
      },
    });
    expect(
      (result.value as ConfigDiffReport).differences.map((entry) => [
        entry.path,
        entry.after?.layer,
      ]),
    ).toEqual([
      ['llm.maxRetriesPerSkill', 'environment'],
      ['llm.provider', 'repository'],
      ['mode', 'cli'],
      ['testing.groundLocators', 'profile'],
      ['testing.pomMode', 'organization'],
      ['testing.testDir', 'repository'],
    ]);
    expect(result.diagnostics).toContainEqual(
      expect.objectContaining({ kind: 'deprecated', path: 'paths.testDir', side: 'target' }),
    );
    expect(readFileSync(configPath, 'utf8')).toBe(original);
    expect(readdirSync(cwd, { recursive: true }).sort()).toEqual(before);
    expect(JSON.stringify(result)).not.toContain('private-tests');
  });

  it('filters a section and treats arrays as atomic values', async () => {
    writeFileSync(
      configPath,
      'version: 1\nmode: FULL\ntesting:\n  locatorPreference: [role, data-testid]\n  pomMode: on\n',
    );
    const result = await diff({ key: 'testing' });
    expect((result.value as ConfigDiffReport).differences.map((entry) => entry.path)).toEqual([
      'testing.locatorPreference',
      'testing.pomMode',
    ]);
    expect(JSON.stringify(result)).not.toContain('data-testid');
    expect((await diff({ key: 'llm.provider' })).value).toMatchObject({ changed: false });
  });

  it('accepts keys present only in the baseline but rejects unknown keys', async () => {
    profile('local', 'llm:\n  model: baseline-only\n');
    expect((await diff({ againstProfile: 'local', key: 'llm.model' })).value).toMatchObject({
      differences: [{ path: 'llm.model', kind: 'removed' }],
    });
    expect((await diff({ key: 'not.a.key' })).error?.code).toBe('qaira.config.key_missing');
  });

  it.each(['absent', '../outside', ''])(
    'rejects unavailable or unsafe baseline profile %j',
    async (againstProfile) => {
      const result = await diff({ againstProfile });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.config.invalid');
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({ severity: 'error', side: 'baseline' }),
      );
    },
  );

  it.each(['version: 1\nmode: secret-invalid-mode\n', 'version: 1\napp: [secret-unclosed\n'])(
    'redacts schema and YAML parser failures',
    async (text) => {
      writeFileSync(configPath, text);
      const result = await diff();
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(JSON.stringify(result)).not.toContain('secret');
      expect(readFileSync(configPath, 'utf8')).toBe(text);
    },
  );

  it('redacts invalid environment JSON and baseline YAML diagnostics', async () => {
    profile('broken', 'app: [baseline-secret\n');
    const result = await diff({
      againstProfile: 'broken',
      configSelection: { env: { QAIRA_CONFIG_OVERRIDES: '{"secret-json' } },
    });
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ side: 'baseline' }),
        expect.objectContaining({ side: 'target' }),
      ]),
    );
  });

  it('keeps warning kinds and locations without exposing unknown or ignored values', async () => {
    writeFileSync(
      configPath,
      'version: 1\napiKey: unknown-secret\nllm:\n  model: active-secret\n  models:\n    tier1: ignored-secret\n',
    );
    const result = await diff();
    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    expect(result.diagnostics?.map((entry) => entry.kind)).toEqual(
      expect.arrayContaining(['unknown', 'ignored', 'conflict']),
    );
    expect(JSON.stringify(result)).not.toContain('secret');
  });

  it('renders human and JSON reports while respecting quiet mode', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    await diff({ quiet: false });
    expect(stdout.mock.calls.flat().join('')).toContain('No configuration value differences.');
    writeFileSync(configPath, 'version: 1\napp:\n  baseUrl: https://private-value.test\n');
    stdout.mockClear();
    await diff({ quiet: false });
    expect(stdout.mock.calls.flat().join('')).toContain(
      'added app.baseUrl: (absent) -> repository: .qaira/config.yaml',
    );
    expect(stdout.mock.calls.flat().join('')).not.toContain('private-value');
    stdout.mockClear();
    const result = await diff({ quiet: false, json: true });
    expect(JSON.parse(stdout.mock.calls.flat().join(''))).toEqual(result.value);
    stdout.mockClear();
    await diff({ json: true });
    expect(stdout).not.toHaveBeenCalled();
  });
});
