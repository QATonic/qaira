import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const builtCli = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'qaira-diff-e2e-'));
  mkdirSync(path.join(cwd, '.qaira', 'profiles'), { recursive: true });
  writeFileSync(path.join(cwd, '.qaira', 'config.yaml'), 'version: 1\n');
  writeFileSync(path.join(cwd, '.qaira', 'profiles', 'local.yaml'), 'mode: FULL\n');
  writeFileSync(path.join(cwd, '.qaira', 'profiles', 'ci.yaml'), 'mode: LITE\n');
});

afterEach(() => {
  rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function runCli(args: string[]) {
  return spawnSync(process.execPath, [builtCli, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, QAIRA_PROFILE: '', QAIRA_ORG_CONFIG: '', QAIRA_CONFIG_OVERRIDES: '' },
  });
}

describe('built CLI configuration diff', () => {
  it('renders a read-only human diff and supports key/profile selectors', () => {
    const before = readFileSync(path.join(cwd, '.qaira', 'config.yaml'), 'utf8');
    const result = runCli([
      '--profile',
      'ci',
      'config',
      'diff',
      'mode',
      '--against-profile',
      'local',
    ]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(
      'changed mode: profile: .qaira/profiles/local.yaml -> profile: .qaira/profiles/ci.yaml',
    );
    expect(result.stdout).not.toMatch(/FULL|LITE|TRUST/);
    expect(readFileSync(path.join(cwd, '.qaira', 'config.yaml'), 'utf8')).toBe(before);
    expect(readdirSync(path.join(cwd, '.qaira')).sort()).toEqual(['config.yaml', 'profiles']);
  });

  it.each(['--json', '--jsonl'])('emits exactly one value-free terminal record with %s', (flag) => {
    writeFileSync(
      path.join(cwd, '.qaira', 'config.yaml'),
      'version: 1\napp:\n  baseUrl: https://credential:private-token@example.test\n',
    );
    const result = runCli([flag, '--mode', 'TRUST', 'config', 'diff']);
    expect(result.status).toBe(0);
    const lines = result.stdout.trim().split('\n');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      kind: 'result',
      command: 'config.diff',
      status: 'ok',
      exitCode: 0,
      data: {
        value: {
          valuesRedacted: true,
          changed: true,
          differences: [
            { path: 'app.baseUrl', kind: 'added' },
            { path: 'mode', kind: 'changed', after: { layer: 'cli', source: 'CLI flags' } },
          ],
        },
      },
    });
    expect(result.stdout + result.stderr).not.toMatch(
      /private-token|credential|example\.test|TRUST/,
    );
  });

  it('returns a stable redacted error for invalid YAML and never creates a backup', () => {
    const invalid = 'version: 1\napp: [private-token\n';
    const configPath = path.join(cwd, '.qaira', 'config.yaml');
    writeFileSync(configPath, invalid);
    const result = runCli(['--json', 'config', 'diff']);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      kind: 'error',
      command: 'config.diff',
      error: { code: 'qaira.config.invalid' },
    });
    expect(result.stdout + result.stderr).not.toContain('private-token');
    expect(readFileSync(configPath, 'utf8')).toBe(invalid);
    expect(readdirSync(path.join(cwd, '.qaira')).sort()).toEqual(['config.yaml', 'profiles']);
  });
});
