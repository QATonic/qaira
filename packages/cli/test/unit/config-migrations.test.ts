import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse as yamlParse } from 'yaml';

import {
  applyConfigMigration,
  planConfigMigration,
  type ConfigMigrationError,
} from '../../src/config-migrations.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('configuration migrations', () => {
  it('previews pre-versioned deprecated paths without mutating input or exposing values', () => {
    const text =
      '# keep this project note\n' +
      'paths:\n  testDir: private-tests\n' +
      'test:\n  domainSensitivity: regulated\n';
    const plan = planConfigMigration(text);

    expect(plan).toMatchObject({ sourceVersion: 0, targetVersion: 1, changed: true });
    expect(plan.operations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'move',
          fromPath: 'paths.testDir',
          toPath: 'testing.testDir',
        }),
        expect.objectContaining({
          action: 'move',
          fromPath: 'test.domainSensitivity',
          toPath: 'testing.domainSensitivity',
        }),
        expect.objectContaining({ action: 'set-version', toPath: 'version' }),
      ]),
    );
    expect(JSON.stringify(plan.operations)).not.toContain('private-tests');
    expect(plan.migratedText).toContain('# keep this project note');
    const migrated = yamlParse(plan.migratedText) as Record<string, unknown>;
    expect(migrated).toMatchObject({
      version: 1,
      testing: { testDir: 'private-tests', domainSensitivity: 'regulated' },
    });
    expect(migrated).not.toHaveProperty('paths');
    expect(migrated).not.toHaveProperty('test');
    expect(text).toContain('paths:');
  });

  it('preserves the current key when a deprecated key conflicts', () => {
    const plan = planConfigMigration(
      'version: 1\npaths:\n  testDir: legacy\ntesting:\n  testDir: current\n',
    );
    const migrated = yamlParse(plan.migratedText) as Record<string, unknown>;

    expect(plan.operations).toContainEqual(
      expect.objectContaining({
        action: 'remove-conflict',
        fromPath: 'paths.testDir',
        toPath: 'testing.testDir',
      }),
    );
    expect(migrated).toMatchObject({ version: 1, testing: { testDir: 'current' } });
    expect(migrated).not.toHaveProperty('paths');
  });

  it('refuses configs from a future schema version', () => {
    expect(() => planConfigMigration('version: 2\n')).toThrowError(
      expect.objectContaining<Partial<ConfigMigrationError>>({
        code: 'qaira.config.migration_future_version',
      }),
    );
  });

  it('returns stable errors for malformed versions and unsafe structures', () => {
    for (const [text, code] of [
      ['version: one\n', 'qaira.config.migration_invalid_version'],
      [
        'version: 1\npaths:\n  testDir: legacy\ntesting: not-a-map\n',
        'qaira.config.migration_invalid_result',
      ],
      ['version: 1\nversion: 1\n', 'qaira.config.migration_parse_failed'],
    ]) {
      try {
        planConfigMigration(text);
        throw new Error('expected migration planning to fail');
      } catch (error) {
        expect(error).toMatchObject({ code });
      }
    }
  });

  it('applies atomically with a backup and becomes idempotent', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'qaira-config-migration-'));
    tempDirs.push(dir);
    const configPath = path.join(dir, 'config.yaml');
    const original = 'paths:\n  testDir: legacy-tests\n';
    writeFileSync(configPath, original);

    const applied = applyConfigMigration(configPath);
    expect(applied.changed).toBe(true);
    expect(applied.backupPath).toBe(`${configPath}.bak`);
    expect(readFileSync(applied.backupPath!, 'utf-8')).toBe(original);
    expect(yamlParse(readFileSync(configPath, 'utf-8'))).toMatchObject({
      version: 1,
      testing: { testDir: 'legacy-tests' },
    });

    const second = applyConfigMigration(configPath);
    expect(second.changed).toBe(false);
    expect(second.backupPath).toBeUndefined();
  });

  it('never overwrites an existing backup', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'qaira-config-migration-backup-'));
    tempDirs.push(dir);
    const configPath = path.join(dir, 'config.yaml');
    writeFileSync(configPath, 'paths:\n  testDir: legacy-tests\n');
    writeFileSync(`${configPath}.bak`, 'older backup\n');

    const applied = applyConfigMigration(configPath);
    expect(applied.backupPath).toBe(`${configPath}.bak.1`);
    expect(readFileSync(`${configPath}.bak`, 'utf-8')).toBe('older backup\n');
  });
});

describe('configuration migrations — telemetry removed (defect 9f)', () => {
  it('removes a telemetry block left by an older qaira init', () => {
    const text =
      'version: 1\nmode: LITE\ntelemetry:\n  enabled: false\n  endpoint: https://telemetry.qaira.dev/v1\n';
    const plan = planConfigMigration(text);
    expect(plan.changed).toBe(true);
    expect(plan.operations).toEqual([
      expect.objectContaining({
        id: 'config.v1.telemetry-removed',
        action: 'remove',
        toPath: 'telemetry',
      }),
    ]);
    expect(plan.migratedText).not.toMatch(/telemetry/);
    expect(yamlParse(plan.migratedText)).toEqual({ version: 1, mode: 'LITE' });
  });
});
