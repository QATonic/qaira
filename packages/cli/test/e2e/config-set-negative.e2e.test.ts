/**
 * Defect 9c: `qaira config set <key> -5` treated `-5` as an unknown option.
 * A negative number is a value; the schema decides whether it is allowed.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const builtCli = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
let cwd: string;
let configPath: string;

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'qaira-config-neg-'));
  mkdirSync(path.join(cwd, '.qaira'), { recursive: true });
  configPath = path.join(cwd, '.qaira', 'config.yaml');
  writeFileSync(configPath, 'version: 1\n');
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function runCli(args: string[]) {
  const r = spawnSync(process.execPath, [builtCli, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, QAIRA_PROFILE: '', QAIRA_ORG_CONFIG: '', QAIRA_CONFIG_OVERRIDES: '' },
  });
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
}

describe('qaira config set with a negative value', () => {
  it('passes -5 to schema validation, which rejects it with its normal error', () => {
    const r = runCli(['config', 'set', 'llm.maxLlmCallsPerWorkflow', '-5']);
    expect(r.out).not.toContain('unknown option');
    expect(r.out).toContain('Number must be greater than 0');
    expect(r.status).toBe(1);
    expect(readFileSync(configPath, 'utf8')).toBe('version: 1\n');
  });

  it('also works with -- and with a decimal, and keeps global flags after the value', () => {
    expect(runCli(['config', 'set', 'llm.maxLlmCallsPerWorkflow', '--', '-5']).out).toContain(
      'Number must be greater than 0',
    );
    expect(runCli(['config', 'set', 'visual.diffThresholdPercent', '-0.5']).out).not.toContain(
      'unknown option',
    );
    const json = runCli(['config', 'set', 'llm.maxLlmCallsPerWorkflow', '-5', '--json']);
    expect(JSON.parse(json.out.trim().split('\n')[0]!)).toMatchObject({
      kind: 'error',
      exitCode: 1,
    });
  });

  it('a positive value is still written', () => {
    const r = runCli(['config', 'set', 'llm.maxLlmCallsPerWorkflow', '7']);
    expect(r.status).toBe(0);
    expect(readFileSync(configPath, 'utf8')).toContain('maxLlmCallsPerWorkflow: 7');
  });

  it('a mistyped flag is still an unknown option, not a value', () => {
    const r = runCli(['config', 'set', 'llm.maxLlmCallsPerWorkflow', '--bogus']);
    expect(r.status).toBe(1);
    expect(r.out).toContain("unknown option '--bogus'");
    expect(readFileSync(configPath, 'utf8')).toBe('version: 1\n');
  });
});
