import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as yamlParse } from 'yaml';
import { Storage } from '@qaira/runtime';
import { ExitCode } from '../../../src/exit-codes.js';
import { runInit } from '../../../src/commands/init.js';
import { CONFIG_SCHEMA_COMMENT, createConfigJsonSchemas } from '../../../src/config-schema.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-init-'));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function seedPackageJson(content: object = { name: 'sample-app' }): void {
  writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify(content, null, 2), 'utf-8');
}

describe('runInit', () => {
  it('writes and reports offline schemas and a matching YAML modeline', () => {
    seedPackageJson();
    const result = runInit({ cwd: tmpDir });
    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    for (const [name, schema] of Object.entries(createConfigJsonSchemas())) {
      expect(JSON.parse(readFileSync(path.join(tmpDir, '.qaira', name), 'utf8'))).toEqual(schema);
      expect(result.filesWritten).toContain(path.join('.qaira', name));
    }
    const text = readFileSync(path.join(tmpDir, '.qaira', 'config.yaml'), 'utf8');
    expect(text.startsWith(CONFIG_SCHEMA_COMMENT)).toBe(true);
    expect(existsSync(path.join(tmpDir, '.vscode'))).toBe(false);
  });

  it('does not alter existing editor settings', () => {
    seedPackageJson();
    mkdirSync(path.join(tmpDir, '.vscode'));
    const settings = path.join(tmpDir, '.vscode', 'settings.json');
    writeFileSync(settings, '{"yaml.validate":false}\n');
    expect(runInit({ cwd: tmpDir }).exitCode).toBe(ExitCode.SUCCESS);
    expect(readFileSync(settings, 'utf8')).toBe('{"yaml.validate":false}\n');
  });

  it('rejects a directory that is neither a project nor empty', () => {
    writeFileSync(path.join(tmpDir, 'random.txt'), 'hi');
    const result = runInit({ cwd: tmpDir, nonInteractive: true });
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(result.error?.code).toBe('qaira.init.no_project');
  });

  it('initialises an empty directory with --force', () => {
    const result = runInit({ cwd: tmpDir, nonInteractive: true, force: true });
    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    expect(existsSync(path.join(tmpDir, '.qaira'))).toBe(true);
  });

  it('writes config.yaml, workflows.db, .gitignore, QAIRA.md on a fresh project', () => {
    seedPackageJson();
    const result = runInit({ cwd: tmpDir, nonInteractive: true });

    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    expect(existsSync(path.join(tmpDir, '.qaira', 'config.yaml'))).toBe(true);
    expect(existsSync(path.join(tmpDir, '.qaira', 'workflows.db'))).toBe(true);
    expect(existsSync(path.join(tmpDir, '.qaira', '.gitignore'))).toBe(true);
    expect(existsSync(path.join(tmpDir, 'QAIRA.md'))).toBe(true);
  });

  it('config.yaml validates against QairaConfig schema with LITE default', () => {
    seedPackageJson();
    runInit({ cwd: tmpDir, nonInteractive: true });
    const yamlText = readFileSync(path.join(tmpDir, '.qaira', 'config.yaml'), 'utf-8');
    const parsed = yamlParse(yamlText) as Record<string, unknown>;
    expect(parsed['version']).toBe(1);
    expect(parsed['mode']).toBe('LITE');
  });

  it('honours --mode=FULL', () => {
    seedPackageJson();
    runInit({ cwd: tmpDir, nonInteractive: true, mode: 'FULL' });
    const parsed = yamlParse(
      readFileSync(path.join(tmpDir, '.qaira', 'config.yaml'), 'utf-8'),
    ) as Record<string, unknown>;
    expect(parsed['mode']).toBe('FULL');
  });

  it('refuses --mode=TRUST, which project config cannot hold, before writing anything', () => {
    seedPackageJson();
    const result = runInit({ cwd: tmpDir, nonInteractive: true, mode: 'TRUST' });
    expect(result.exitCode).toBe(ExitCode.USER_ERROR);
    expect(result.error?.code).toBe('qaira.init.trust_not_in_project');
    expect(existsSync(path.join(tmpDir, '.qaira', 'config.yaml'))).toBe(false);
  });

  it('runs migrations on the new DB so tables exist', () => {
    seedPackageJson();
    const result = runInit({ cwd: tmpDir, nonInteractive: true });
    expect(result.migrations?.applied).toContain('0001_init.sql');

    const s = Storage.open(path.join(tmpDir, '.qaira', 'workflows.db'));
    const tables = s.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as Array<{ name: string }>;
    s.close();
    const names = tables.map((t) => t.name);
    expect(names).toContain('workflows');
    expect(names).toContain('audit_log');
  });

  it('renders QAIRA.md with no leftover placeholders', () => {
    seedPackageJson({ name: 'my-app', dependencies: { next: '^15', react: '^19' } });
    runInit({ cwd: tmpDir, nonInteractive: true });
    const md = readFileSync(path.join(tmpDir, 'QAIRA.md'), 'utf-8');
    expect(md).not.toMatch(/\{\{[^}]+\}\}/);
    expect(md).toContain('my-app');
    expect(md).toMatch(/Next\.js/);
  });

  it('refuses to overwrite an existing .qaira/ without --force', () => {
    seedPackageJson();
    runInit({ cwd: tmpDir, nonInteractive: true });
    const second = runInit({ cwd: tmpDir, nonInteractive: true });
    expect(second.exitCode).toBe(ExitCode.USER_ERROR);
    expect(second.error?.code).toBe('qaira.init.exists');
  });

  it('overwrites .qaira/ when --force is passed', () => {
    seedPackageJson();
    runInit({ cwd: tmpDir, nonInteractive: true });
    const second = runInit({ cwd: tmpDir, nonInteractive: true, force: true });
    expect(second.exitCode).toBe(ExitCode.SUCCESS);
  });

  it('preserves an existing user-edited QAIRA.md when run again without --force-able context', () => {
    seedPackageJson();
    writeFileSync(path.join(tmpDir, 'QAIRA.md'), 'user-edited content', 'utf-8');
    // First init: would write QAIRA.md (it doesn't exist yet from .qaira pov),
    // but our user already put one — confirm we don't clobber.
    runInit({ cwd: tmpDir, nonInteractive: true });
    expect(readFileSync(path.join(tmpDir, 'QAIRA.md'), 'utf-8')).toBe('user-edited content');
  });

  it('overwrites QAIRA.md when --force is passed', () => {
    seedPackageJson();
    writeFileSync(path.join(tmpDir, 'QAIRA.md'), 'old content', 'utf-8');
    runInit({ cwd: tmpDir, nonInteractive: true, force: true });
    const md = readFileSync(path.join(tmpDir, 'QAIRA.md'), 'utf-8');
    expect(md).not.toBe('old content');
    expect(md).toContain('## Project Overview');
  });
});

// Defect 9f: Qaira has no telemetry, so a new config carries no telemetry block or endpoint.
describe('runInit — no telemetry setting', () => {
  it('writes a config.yaml with no telemetry block or endpoint', () => {
    const r = runInit({ cwd: tmpDir, nonInteractive: true });
    expect(r.exitCode).toBe(ExitCode.SUCCESS);
    const text = readFileSync(path.join(tmpDir, '.qaira', 'config.yaml'), 'utf-8');
    expect(text).not.toMatch(/telemetry/i);
  });
});
