import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as yamlParse, stringify as yamlStringify } from 'yaml';
import { runConfig } from '../../../src/commands/config.js';
import { runInit } from '../../../src/commands/init.js';
import { ExitCode } from '../../../src/exit-codes.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-config-cmd-'));
  runInit({ cwd: tmpDir, nonInteractive: true, force: true });
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function quietStdout(): () => void {
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  return () => spy.mockRestore();
}

// ── Argument validation ───────────────────────────────────────────

describe('runConfig — argument validation', () => {
  it('rejects an uninitialised project', async () => {
    const otherDir = mkdtempSync(path.join(tmpdir(), 'qaira-config-uninit-'));
    try {
      const result = await runConfig({ cwd: otherDir, verb: 'get' });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.config.not_initialized');
    } finally {
      rmSync(otherDir, { recursive: true, force: true });
    }
  });

  it('rejects unknown verbs', async () => {
    const result = await runConfig({
      cwd: tmpDir,
      verb: 'frobnicate' as any,
    });
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(result.error?.code).toBe('qaira.config.unknown_verb');
  });
});

// ── get ──────────────────────────────────────────────────────────

describe('runConfig get', () => {
  it('returns the full raw config when no key is given', async () => {
    const restore = quietStdout();
    try {
      const result = await runConfig({ cwd: tmpDir, verb: 'get' });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      const cfg = result.value as Record<string, unknown>;
      expect(cfg['mode']).toBe('LITE');
    } finally {
      restore();
    }
  });

  it('returns a specific key value', async () => {
    const restore = quietStdout();
    try {
      const result = await runConfig({ cwd: tmpDir, verb: 'get', key: 'mode' });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.value).toBe('LITE');
    } finally {
      restore();
    }
  });

  it('walks dotted paths into nested keys', async () => {
    const restore = quietStdout();
    try {
      const result = await runConfig({
        cwd: tmpDir,
        verb: 'get',
        key: 'llm.maxLlmCallsPerWorkflow',
      });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.value).toBe(20);
    } finally {
      restore();
    }
  });

  it('returns key_missing for a known but unset key with a helpful nudge', async () => {
    const result = await runConfig({ cwd: tmpDir, verb: 'get', key: 'llm.model' });
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(result.error?.code).toBe('qaira.config.key_missing');
    // Friction fix (W11-T4): bare "not found" was leaving users
    // wondering what to type next. Confirm both nudges are present.
    expect(result.error?.message).toContain('qaira config show');
    expect(result.error?.message).toContain('qaira config set llm.model');
  });

  it('returns unknown_key for a key the schema does not have', async () => {
    const result = await runConfig({ cwd: tmpDir, verb: 'get', key: 'nonexistent.path' });
    expect(result.error?.code).toBe('qaira.config.unknown_key');
    expect(result.error?.message).not.toContain('config set nonexistent.path');
  });

  it('emits parseable JSON when --json is set (full config)', async () => {
    const chunks: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
      chunks.push(typeof c === 'string' ? c : c.toString('utf-8'));
      return true;
    });
    try {
      await runConfig({ cwd: tmpDir, verb: 'get', json: true });
      const out = chunks.join('').trim();
      expect(() => JSON.parse(out) as unknown).not.toThrow();
    } finally {
      spy.mockRestore();
    }
  });
});

// ── set ──────────────────────────────────────────────────────────

describe('runConfig set', () => {
  it.each([
    '# yaml-language-server: $schema=./config-v1.schema.json\n',
    '# yaml-language-server: $schema=../custom.json\r\n',
    '',
  ])('preserves existing schema associations without adding one: %s', async (modeline) => {
    const configPath = path.join(tmpDir, '.qaira', 'config.yaml');
    writeFileSync(configPath, modeline + 'version: 1\nmode: LITE\n');
    const result = await runConfig({
      cwd: tmpDir,
      verb: 'set',
      key: 'mode',
      value: 'FULL',
      quiet: true,
    });
    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    const text = readFileSync(configPath, 'utf8');
    expect(text.startsWith(modeline.replaceAll('\r\n', '\n') + 'version: 1\n')).toBe(true);
    expect(yamlParse(text)).toEqual({ version: 1, mode: 'FULL' });
  });

  it('writes a primitive value to disk and re-reads correctly', async () => {
    const restore = quietStdout();
    try {
      const r = await runConfig({ cwd: tmpDir, verb: 'set', key: 'mode', value: 'FULL' });
      expect(r.exitCode).toBe(ExitCode.SUCCESS);
      // Read on disk
      const text = readFileSync(path.join(tmpDir, '.qaira', 'config.yaml'), 'utf-8');
      const parsed = yamlParse(text) as Record<string, unknown>;
      expect(parsed['mode']).toBe('FULL');
    } finally {
      restore();
    }
  });

  it('refuses to write mode TRUST into project config and leaves the file unchanged', async () => {
    const configPath = path.join(tmpDir, '.qaira', 'config.yaml');
    const before = readFileSync(configPath, 'utf-8');
    const r = await runConfig({ cwd: tmpDir, verb: 'set', key: 'mode', value: 'trust' });
    expect(r.exitCode).toBe(ExitCode.USER_ERROR);
    expect(r.error?.code).toBe('qaira.config.trust_not_in_project');
    expect(r.error?.message).toContain('--mode TRUST');
    expect(readFileSync(configPath, 'utf-8')).toBe(before);
  });

  it('coerces "15" to a number for integer fields', async () => {
    const restore = quietStdout();
    try {
      const r = await runConfig({
        cwd: tmpDir,
        verb: 'set',
        key: 'llm.maxLlmCallsPerWorkflow',
        value: '20',
      });
      expect(r.exitCode).toBe(ExitCode.SUCCESS);
      expect(r.value).toBe(20);
      const text = readFileSync(path.join(tmpDir, '.qaira', 'config.yaml'), 'utf-8');
      const parsed = yamlParse(text) as { llm: { maxLlmCallsPerWorkflow: number } };
      expect(parsed.llm.maxLlmCallsPerWorkflow).toBe(20);
    } finally {
      restore();
    }
  });

  it('coerces "true" / "false" to booleans', async () => {
    const restore = quietStdout();
    try {
      // testing.groundLocators is a bool field in QairaConfig.
      const r = await runConfig({
        cwd: tmpDir,
        verb: 'set',
        key: 'testing.groundLocators',
        value: 'false',
      });
      expect(r.exitCode).toBe(ExitCode.SUCCESS);
      expect(r.value).toBe(false);
    } finally {
      restore();
    }
  });

  it('rejects values that fail schema validation (no on-disk corruption)', async () => {
    const restore = quietStdout();
    try {
      const before = readFileSync(path.join(tmpDir, '.qaira', 'config.yaml'), 'utf-8');
      const r = await runConfig({
        cwd: tmpDir,
        verb: 'set',
        key: 'mode',
        value: 'BOGUS', // not in the Mode enum
      });
      expect(r.exitCode).toBe(ExitCode.USER_ERROR);
      expect(r.error?.code).toBe('qaira.config.invalid');
      // File untouched.
      const after = readFileSync(path.join(tmpDir, '.qaira', 'config.yaml'), 'utf-8');
      expect(after).toBe(before);
    } finally {
      restore();
    }
  });

  it('errors when key is missing', async () => {
    const r = await runConfig({ cwd: tmpDir, verb: 'set', value: 'x' });
    expect(r.exitCode).toBe(ExitCode.USER_ERROR);
    expect(r.error?.code).toBe('qaira.config.no_key');
  });

  it('errors when value is missing', async () => {
    const r = await runConfig({ cwd: tmpDir, verb: 'set', key: 'mode' });
    expect(r.exitCode).toBe(ExitCode.USER_ERROR);
    expect(r.error?.code).toBe('qaira.config.no_value');
  });
});

// ── show ──────────────────────────────────────────────────────────

describe('runConfig show', () => {
  it('returns the resolved config with defaults applied', async () => {
    const restore = quietStdout();
    try {
      const r = await runConfig({ cwd: tmpDir, verb: 'show' });
      expect(r.exitCode).toBe(ExitCode.SUCCESS);
      const cfg = r.value as { llm: { models: { tier1: string } } };
      // tier1 is a default — guaranteed present in show output even
      // when config.yaml didn't list it.
      expect(typeof cfg.llm.models.tier1).toBe('string');
    } finally {
      restore();
    }
  });

  // OpenAI live run (Q12): a typo'd key got no hint; `get` even suggested
  // setting the typo; a missing --against-profile read "invalid configuration".
  it('suggests the closest key for a typo in set and get', async () => {
    const restore = quietStdout();
    try {
      const set = await runConfig({ cwd: tmpDir, verb: 'set', key: 'llm.modle', value: 'x' });
      expect(set.error?.message).toMatch(/did you mean "llm\.model"/i);
      const get = await runConfig({ cwd: tmpDir, verb: 'get', key: 'llm.modle' });
      expect(get.error?.code).toBe('qaira.config.unknown_key');
      expect(get.error?.message).toMatch(/did you mean "llm\.model"/i);
      expect(get.error?.message).not.toMatch(/config set llm\.modle/);
    } finally {
      restore();
    }
  });

  it('names a missing profile in config diff', async () => {
    const restore = quietStdout();
    try {
      const r = await runConfig({ cwd: tmpDir, verb: 'diff', againstProfile: 'nope' });
      expect(r.exitCode).toBe(ExitCode.USER_ERROR);
      expect(r.error?.message).toMatch(/nope/);
    } finally {
      restore();
    }
  });

  // OpenAI live run (Q12): with the openai provider, show listed only the
  // (unused) Claude tier models and never the model actually called.
  it('names the model in effect for the configured provider', async () => {
    await runConfig({ cwd: tmpDir, verb: 'set', key: 'llm.provider', value: 'openai' });
    const printed: string[] = [];
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
      printed.push(String(c));
      return true;
    });
    try {
      const r = await runConfig({ cwd: tmpDir, verb: 'show' });
      expect(r.effectiveModel).toBe('gpt-6.1-sol');
      expect(printed.join('')).toMatch(/model in use: gpt-6\.1-sol \(openai default\)/);
    } finally {
      spy.mockRestore();
    }
  });

  it('surfaces invalid config files as a USER_ERROR', async () => {
    const cfgPath = path.join(tmpDir, '.qaira', 'config.yaml');
    writeFileSync(cfgPath, 'mode: NOT_A_MODE\nversion: 1\n');
    const r = await runConfig({ cwd: tmpDir, verb: 'show' });
    expect(r.exitCode).toBe(ExitCode.USER_ERROR);
    expect(r.error?.code).toBe('qaira.config.invalid');
  });
});

// ── validate / explain ───────────────────────────────────────────

describe('runConfig validate', () => {
  it('reports unknown and accepted-but-ignored settings without mutating the file', async () => {
    const configPath = path.join(tmpDir, '.qaira', 'config.yaml');
    const config = yamlParse(readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
    config['mdoe'] = 'TRUST';
    config['telemetry'] = { enabled: true };
    writeFileSync(configPath, yamlStringify(config));
    const before = readFileSync(configPath, 'utf-8');
    const restore = quietStdout();
    try {
      const result = await runConfig({ cwd: tmpDir, verb: 'validate' });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.diagnostics).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ kind: 'unknown', path: 'mdoe' }),
          expect.objectContaining({ kind: 'deprecated', path: 'telemetry' }),
        ]),
      );
      expect(readFileSync(configPath, 'utf-8')).toBe(before);
    } finally {
      restore();
    }
  });

  it('returns a user error for schema-invalid values', async () => {
    writeFileSync(path.join(tmpDir, '.qaira', 'config.yaml'), 'version: 1\nmode: TURBO\n');
    const restore = quietStdout();
    try {
      const result = await runConfig({ cwd: tmpDir, verb: 'validate' });
      expect(result.exitCode).toBe(ExitCode.USER_ERROR);
      expect(result.error?.code).toBe('qaira.config.invalid');
      expect(result.diagnostics).toContainEqual(
        expect.objectContaining({ kind: 'invalid', path: 'mode' }),
      );
    } finally {
      restore();
    }
  });
});

describe('runConfig explain', () => {
  it('identifies repository overrides and defaulted values', async () => {
    writeFileSync(path.join(tmpDir, '.qaira', 'config.yaml'), 'version: 1\nmode: FULL\n');
    const restore = quietStdout();
    try {
      const mode = await runConfig({ cwd: tmpDir, verb: 'explain', key: 'mode' });
      expect(mode.explanations).toContainEqual(
        expect.objectContaining({ path: 'mode', layer: 'repository' }),
      );

      const provider = await runConfig({
        cwd: tmpDir,
        verb: 'explain',
        key: 'llm.provider',
      });
      expect(provider.value).toBe('anthropic');
      expect(provider.explanations).toContainEqual(
        expect.objectContaining({ path: 'llm.provider', layer: 'defaults' }),
      );
    } finally {
      restore();
    }
  });

  it('returns key_missing when the resolved path does not exist', async () => {
    const result = await runConfig({ cwd: tmpDir, verb: 'explain', key: 'does.not.exist' });
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(result.error?.code).toBe('qaira.config.key_missing');
  });

  it('explains profile, environment, and CLI winners from discovered layers', async () => {
    const profilesDir = path.join(tmpDir, '.qaira', 'profiles');
    mkdirSync(profilesDir, { recursive: true });
    writeFileSync(path.join(profilesDir, 'ci.yaml'), 'mode: FULL\n');
    const restore = quietStdout();
    try {
      const result = await runConfig({
        cwd: tmpDir,
        verb: 'explain',
        key: 'mode',
        configSelection: {
          profile: 'ci',
          env: { QAIRA_CONFIG_OVERRIDES: JSON.stringify({ mode: 'LITE' }) },
          cliOverrides: { mode: 'TRUST' },
        },
      });

      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.value).toBe('TRUST');
      expect(result.explanations).toContainEqual(
        expect.objectContaining({ path: 'mode', layer: 'cli', source: 'CLI flags' }),
      );
    } finally {
      restore();
    }
  });
});

describe('runConfig migrate', () => {
  it('previews without writing, then applies only with the explicit write flag', async () => {
    const configPath = path.join(tmpDir, '.qaira', 'config.yaml');
    const legacy = 'version: 1\npaths:\n  testDir: legacy-tests\n';
    writeFileSync(configPath, legacy);
    const restore = quietStdout();
    try {
      const preview = await runConfig({ cwd: tmpDir, verb: 'migrate' });
      expect(preview.exitCode).toBe(ExitCode.SUCCESS);
      expect(preview.value).toMatchObject({ changed: true, applied: false });
      expect(JSON.stringify(preview.value)).not.toContain('legacy-tests');
      expect(readFileSync(configPath, 'utf-8')).toBe(legacy);

      const applied = await runConfig({ cwd: tmpDir, verb: 'migrate', write: true });
      expect(applied.exitCode).toBe(ExitCode.SUCCESS);
      expect(applied.value).toMatchObject({ changed: true, applied: true });
      expect(readFileSync(`${configPath}.bak`, 'utf-8')).toBe(legacy);
      expect(yamlParse(readFileSync(configPath, 'utf-8'))).toMatchObject({
        version: 1,
        testing: { testDir: 'legacy-tests' },
      });
    } finally {
      restore();
    }
  });

  it('returns a stable user error for future config versions', async () => {
    writeFileSync(path.join(tmpDir, '.qaira', 'config.yaml'), 'version: 99\n');
    const result = await runConfig({ cwd: tmpDir, verb: 'migrate' });
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(result.error?.code).toBe('qaira.config.migration_future_version');
  });
});

// ── edit ──────────────────────────────────────────────────────────

describe('runConfig edit (test injection)', () => {
  it('applies the editForTests rewrite when valid', async () => {
    const restore = quietStdout();
    try {
      const r = await runConfig({
        cwd: tmpDir,
        verb: 'edit',
        editForTests: (text) => text.replace('mode: LITE', 'mode: TRUST'),
      });
      expect(r.exitCode).toBe(ExitCode.SUCCESS);
      const text = readFileSync(path.join(tmpDir, '.qaira', 'config.yaml'), 'utf-8');
      expect(text).toContain('mode: TRUST');
    } finally {
      restore();
    }
  });

  it('rejects invalid YAML', async () => {
    const restore = quietStdout();
    try {
      const r = await runConfig({
        cwd: tmpDir,
        verb: 'edit',
        editForTests: () => 'this: is\n  : not: valid: yaml: at\n all  []',
      });
      expect(r.exitCode).toBe(ExitCode.USER_ERROR);
      expect(r.error?.code).toBe('qaira.config.parse_failed');
    } finally {
      restore();
    }
  });

  it('rejects schema-invalid edits', async () => {
    const restore = quietStdout();
    try {
      const r = await runConfig({
        cwd: tmpDir,
        verb: 'edit',
        editForTests: () => 'mode: TOTALLY_BOGUS\nversion: 1\n',
      });
      expect(r.exitCode).toBe(ExitCode.USER_ERROR);
      expect(r.error?.code).toBe('qaira.config.invalid');
    } finally {
      restore();
    }
  });
});

// Live test: an editor session that saved an invalid config was rejected, but
// the invalid file stayed on disk; and with no EDITOR set, Notepad opened and
// blocked even under --non-interactive.
describe('runConfig edit (real editor process)', () => {
  function editorThatWrites(text: string): string {
    const script = path.join(tmpDir, 'fake-editor.cjs');
    writeFileSync(
      script,
      `require('node:fs').writeFileSync(process.argv[2], ${JSON.stringify(text)});\n`,
    );
    return `"${process.execPath}" "${script}"`;
  }

  it('keeps the config unchanged when the edit is invalid, and keeps the edit aside', async () => {
    const restore = quietStdout();
    try {
      const configPath = path.join(tmpDir, '.qaira', 'config.yaml');
      const before = readFileSync(configPath, 'utf-8');
      const r = await runConfig({
        cwd: tmpDir,
        verb: 'edit',
        editor: editorThatWrites('version: 1\nmode: WRONG\n'),
      });
      expect(r.exitCode).toBe(ExitCode.USER_ERROR);
      expect(r.error?.message).toMatch(/mode: Invalid enum value/);
      expect(r.error?.message).not.toMatch(/"code":/);
      expect(readFileSync(configPath, 'utf-8')).toBe(before);
      expect(readFileSync(path.join(tmpDir, '.qaira', 'config.edit.yaml'), 'utf-8')).toContain(
        'mode: WRONG',
      );
    } finally {
      restore();
    }
  });

  it('saves a valid edit', async () => {
    const restore = quietStdout();
    try {
      const r = await runConfig({
        cwd: tmpDir,
        verb: 'edit',
        editor: editorThatWrites('version: 1\nmode: TRUST\n'),
      });
      expect(r.exitCode).toBe(ExitCode.SUCCESS);
      expect(readFileSync(path.join(tmpDir, '.qaira', 'config.yaml'), 'utf-8')).toContain(
        'mode: TRUST',
      );
    } finally {
      restore();
    }
  });

  it('refuses to open an editor under --non-interactive', async () => {
    const r = await runConfig({ cwd: tmpDir, verb: 'edit', nonInteractive: true });
    expect(r.exitCode).toBe(ExitCode.USER_ERROR);
    expect(r.error?.code).toBe('qaira.config.edit_non_interactive');
  });
});
