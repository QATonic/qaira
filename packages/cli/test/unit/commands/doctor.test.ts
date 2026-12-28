import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as yamlParse, stringify as yamlStringify } from 'yaml';
import { ExitCode } from '../../../src/exit-codes.js';
import {
  DOCTOR_CATEGORIES,
  MIN_NODE_VERSION,
  meetsMinimumNode,
  runDoctor,
  runDoctorDeep,
  runDoctorFix,
  withProviderKeyCheck,
} from '../../../src/commands/doctor.js';
import { runInit } from '../../../src/commands/init.js';
import { unsupportedNodeMessage } from '../../../src/node-version.js';
import { McpServersRepository, Storage } from '@qaira/runtime';
import { installPlaywrightTypeFixture } from '@qaira/runtime/test-helpers';

let tmpDir: string;
const origApiKey = process.env['ANTHROPIC_API_KEY'];
const origSigningPrivateKey = process.env['QAIRA_EVIDENCE_SIGNING_PRIVATE_KEY'];
const origSigningPublicKey = process.env['QAIRA_EVIDENCE_SIGNING_PUBLIC_KEY'];

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-doctor-'));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (origApiKey === undefined) delete process.env['ANTHROPIC_API_KEY'];
  else process.env['ANTHROPIC_API_KEY'] = origApiKey;
  if (origSigningPrivateKey === undefined) delete process.env['QAIRA_EVIDENCE_SIGNING_PRIVATE_KEY'];
  else process.env['QAIRA_EVIDENCE_SIGNING_PRIVATE_KEY'] = origSigningPrivateKey;
  if (origSigningPublicKey === undefined) delete process.env['QAIRA_EVIDENCE_SIGNING_PUBLIC_KEY'];
  else process.env['QAIRA_EVIDENCE_SIGNING_PUBLIC_KEY'] = origSigningPublicKey;
});

/** A stand-in `@playwright/test` whose Chromium lives at `executable` (created when `present`). */
function installFakePlaywright(executable: string, present: boolean): void {
  const moduleDir = path.join(tmpDir, 'node_modules', '@playwright', 'test');
  mkdirSync(moduleDir, { recursive: true });
  writeFileSync(
    path.join(moduleDir, 'index.js'),
    `module.exports = { chromium: { executablePath: () => ${JSON.stringify(executable)} } };`,
  );
  if (present) {
    mkdirSync(path.dirname(executable), { recursive: true });
    writeFileSync(executable, 'test executable');
  }
}

function seedProject(): void {
  writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'p' }), 'utf-8');
}

describe('runDoctor', () => {
  it('emits stable, unique diagnostic metadata with actionable remediation', () => {
    seedProject();
    delete process.env['ANTHROPIC_API_KEY'];

    const r = runDoctor({ cwd: tmpDir });
    const ids = r.checks.map((check) => check.id);

    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).not.toContain('qaira.doctor.internal.unknown_check');
    expect(r.checks.every((check) => DOCTOR_CATEGORIES.includes(check.category))).toBe(true);
    expect(
      r.checks.every(
        (check) =>
          check.severity ===
          (check.status === 'fail' ? 'error' : check.status === 'warn' ? 'warning' : 'info'),
      ),
    ).toBe(true);
    expect(
      r.checks
        .filter((check) => check.status === 'warn' || check.status === 'fail')
        .every((check) => check.remediation !== undefined && check.remediation.length > 0),
    ).toBe(true);
    expect(JSON.stringify(r)).not.toContain('\u001b');
  });

  it('filters checks and exit status by stable category', () => {
    seedProject();

    const project = runDoctor({ cwd: tmpDir, category: 'project' });
    expect(project.checks).toHaveLength(1);
    expect(project.checks[0]).toMatchObject({
      id: 'qaira.doctor.project.directory',
      category: 'project',
      severity: 'error',
      status: 'fail',
    });
    expect(project.exitCode).toBe(ExitCode.TOOL_ERROR);

    const storage = runDoctor({ cwd: tmpDir, category: 'storage' });
    expect(storage.checks).toHaveLength(5);
    expect(storage.checks.every((check) => check.category === 'storage')).toBe(true);
    expect(storage.checks.every((check) => check.status === 'skip')).toBe(true);
    expect(storage.exitCode).toBe(ExitCode.SUCCESS);
  });

  it('reports .qaira missing as fail when init has not run', () => {
    seedProject();
    const r = runDoctor({ cwd: tmpDir });
    expect(r.exitCode).toBe(ExitCode.TOOL_ERROR);
    const dir = r.checks.find((c) => c.name === '.qaira/ directory');
    expect(dir?.status).toBe('fail');
    // SQLite + Audit chain skipped when .qaira is missing.
    expect(r.checks.find((c) => c.name === 'SQLite DB')?.status).toBe('skip');
    expect(r.checks.find((c) => c.name === 'Audit chain')?.status).toBe('skip');
    expect(r.checks.find((c) => c.name === 'Database migrations')?.status).toBe('skip');
  });

  it('reports green on a freshly-initialised project', () => {
    seedProject();
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-test';
    runInit({ cwd: tmpDir, nonInteractive: true });

    const r = runDoctor({ cwd: tmpDir });
    expect(r.exitCode).toBe(ExitCode.SUCCESS);
    expect(r.checks.find((c) => c.name === 'Node version')?.status).toBe('ok');
    expect(r.checks.find((c) => c.name === 'ANTHROPIC_API_KEY')?.status).toBe('ok');
    expect(r.checks.find((c) => c.name === '.qaira/ directory')?.status).toBe('ok');
    expect(r.checks.find((c) => c.name === 'SQLite DB')?.status).toBe('ok');
    expect(r.checks.find((c) => c.name === 'Audit chain')?.status).toBe('ok');
    expect(r.checks.find((c) => c.name === 'Audit chain')?.detail).toMatch(/chain valid/);
    expect(r.checks.find((c) => c.name === 'Database migrations')).toMatchObject({
      id: 'qaira.doctor.storage.migrations',
      status: 'ok',
    });
  });

  it('warns (not fails) when ANTHROPIC_API_KEY is unset', () => {
    seedProject();
    delete process.env['ANTHROPIC_API_KEY'];
    runInit({ cwd: tmpDir, nonInteractive: true });

    const r = runDoctor({ cwd: tmpDir });
    expect(r.checks.find((c) => c.name === 'ANTHROPIC_API_KEY')?.status).toBe('warn');
    // Warning alone shouldn't fail the check.
    expect(r.exitCode).toBe(ExitCode.SUCCESS);
  });

  it('warns (not green) when ANTHROPIC_API_KEY is whitespace-only — matches the real client', () => {
    // A blank/whitespace key is truthy, so the old check gave a false green
    // while the LLM client (which trims) would reject it.
    seedProject();
    process.env['ANTHROPIC_API_KEY'] = '   ';
    runInit({ cwd: tmpDir, nonInteractive: true });

    const r = runDoctor({ cwd: tmpDir });
    const check = r.checks.find((c) => c.name === 'ANTHROPIC_API_KEY');
    expect(check?.status).toBe('warn');
    expect(check?.detail).toMatch(/blank|whitespace/i);
  });

  it('warns when @playwright/test is missing from package.json', () => {
    seedProject();
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-test';
    runInit({ cwd: tmpDir, nonInteractive: true });

    // Nothing resolves, not even from a parent node_modules.
    const r = runDoctor({ cwd: tmpDir, isPackageInstalled: () => false });
    const pw = r.checks.find((c) => c.name === 'Playwright');
    expect(pw?.status).toBe('warn');
    expect(pw?.detail).toMatch(/not detected/);
    expect(r.checks.find((c) => c.name === 'MCP servers')).toMatchObject({
      status: 'ok',
      detail: 'no servers configured',
    });
  });

  // OpenAI live run (Q10): Playwright and axe loaded from a parent
  // node_modules, yet doctor said "not detected" because package.json did
  // not declare them.
  it('reports undeclared packages that still resolve as installed', () => {
    seedProject();
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-test';
    runInit({ cwd: tmpDir, nonInteractive: true });

    const r = runDoctor({ cwd: tmpDir, isPackageInstalled: () => true });
    const pw = r.checks.find((c) => c.name === 'Playwright');
    expect(pw?.status).toBe('ok');
    expect(pw?.detail).toMatch(/not declared in package\.json/);
    const axe = r.checks.find((c) => c.name === 'axe-core (a11y)');
    expect(axe?.status).toBe('ok');
    expect(axe?.detail).toMatch(/not declared in package\.json/);
  });

  it('reports Playwright as ok when @playwright/test is declared and installed', () => {
    writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'p', devDependencies: { '@playwright/test': '^1.49.0' } }),
      'utf-8',
    );
    installFakePlaywright(path.join(tmpDir, 'browser-cache', 'chromium.exe'), true);
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-test';
    runInit({ cwd: tmpDir, nonInteractive: true });

    const r = runDoctor({ cwd: tmpDir });
    const pw = r.checks.find((c) => c.name === 'Playwright');
    expect(pw?.status).toBe('ok');
    // The installed version is reported; the declared range too when it differs.
    expect(pw?.detail).toMatch(/@playwright\/test \S+ installed/);
    expect(pw?.detail).toMatch(/\^1\.49\.0/);
  });

  it('warns when a legacy MCP entry uses an unsupported transport', () => {
    seedProject();
    runInit({ cwd: tmpDir, nonInteractive: true });
    const storage = Storage.open(path.join(tmpDir, '.qaira', 'workflows.db'));
    try {
      new McpServersRepository(storage.db).upsert({
        name: 'legacy-http',
        type: 'http',
        url: 'https://mcp.example.test',
        args: [],
        env: {},
        enabled: true,
        installedAt: '2026-08-17T00:00:00.000Z',
      });
    } finally {
      storage.close();
    }

    const result = runDoctor({ cwd: tmpDir });
    const mcp = result.checks.find((check) => check.name === 'MCP servers');
    expect(mcp?.status).toBe('warn');
    expect(mcp?.detail).toContain('only stdio is available');
  });

  it('detects a corrupted DB file', () => {
    seedProject();
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-test';
    runInit({ cwd: tmpDir, nonInteractive: true });

    // Corrupt the DB by overwriting it with garbage.
    writeFileSync(path.join(tmpDir, '.qaira', 'workflows.db'), 'this is not sqlite');

    const r = runDoctor({ cwd: tmpDir });
    expect(r.exitCode).toBe(ExitCode.TOOL_ERROR);
    const db = r.checks.find((c) => c.name === 'SQLite DB');
    expect(db?.status).toBe('fail');
  });

  it('reports config.yaml as ok for a freshly-initialised project', () => {
    seedProject();
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-test';
    runInit({ cwd: tmpDir, nonInteractive: true });
    const r = runDoctor({ cwd: tmpDir });
    expect(r.checks.find((c) => c.name === 'config.yaml')?.status).toBe('ok');
    expect(r.checks.find((c) => c.name === 'Evidence signing')).toMatchObject({
      status: 'ok',
      detail: 'disabled; evidence bundles are unsigned',
    });
  });

  it('warns about unknown and ignored configuration without changing the file', () => {
    seedProject();
    runInit({ cwd: tmpDir, nonInteractive: true });
    const configPath = path.join(tmpDir, '.qaira', 'config.yaml');
    const config = yamlParse(readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
    config['unknownSetting'] = true;
    config['telemetry'] = { enabled: true };
    writeFileSync(configPath, yamlStringify(config));
    const before = readFileSync(configPath, 'utf-8');

    const result = runDoctor({ cwd: tmpDir, category: 'config' });

    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    expect(result.checks).toHaveLength(1);
    expect(result.checks[0]).toMatchObject({ status: 'warn', severity: 'warning' });
    expect(result.checks[0]?.detail).toContain('unknownSetting');
    expect(result.checks[0]?.detail).toContain('telemetry');
    expect(readFileSync(configPath, 'utf-8')).toBe(before);
  });

  it('previews pending migrations without applying them', () => {
    seedProject();
    runInit({ cwd: tmpDir, nonInteractive: true });
    const dbPath = path.join(tmpDir, '.qaira', 'workflows.db');
    const storage = Storage.open(dbPath, { skipMigrations: true });
    try {
      storage.db.prepare("DELETE FROM __migrations WHERE filename = '0003_xray_capture.sql'").run();
    } finally {
      storage.close();
    }

    const result = runDoctor({ cwd: tmpDir, category: 'storage' });
    const migrations = result.checks.find((check) => check.name === 'Database migrations');

    expect(migrations).toMatchObject({ status: 'warn', severity: 'warning' });
    expect(migrations?.detail).toContain('0003_xray_capture.sql');
    const verification = Storage.open(dbPath, { skipMigrations: true });
    try {
      expect(
        verification.db
          .prepare("SELECT filename FROM __migrations WHERE filename = '0003_xray_capture.sql'")
          .get(),
      ).toBeUndefined();
    } finally {
      verification.close();
    }
  });

  it('isolates malformed migration metadata behind one stable migration check', () => {
    seedProject();
    runInit({ cwd: tmpDir, nonInteractive: true });
    const dbPath = path.join(tmpDir, '.qaira', 'workflows.db');
    const storage = Storage.open(dbPath, { skipMigrations: true });
    try {
      storage.db.exec('DROP TABLE __migrations');
      storage.db.exec(`
        CREATE TABLE __migrations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          filename TEXT NOT NULL UNIQUE
        )
      `);
    } finally {
      storage.close();
    }

    const result = runDoctor({ cwd: tmpDir, category: 'storage' });

    expect(result.checks).toHaveLength(5);
    expect(new Set(result.checks.map((check) => check.id)).size).toBe(5);
    expect(result.checks.find((check) => check.name === 'SQLite DB')?.status).toBe('ok');
    expect(result.checks.find((check) => check.name === 'Database migrations')).toMatchObject({
      status: 'fail',
      severity: 'error',
    });
    expect(result.checks.find((check) => check.name === 'Audit chain')?.status).toBe('ok');
  });

  it('validates enabled evidence signing without exposing key material', () => {
    seedProject();
    runInit({ cwd: tmpDir, nonInteractive: true });
    const configPath = path.join(tmpDir, '.qaira', 'config.yaml');
    const config = yamlParse(readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
    config['evidence'] = {
      signing: {
        enabled: true,
        privateKeyEnv: 'QAIRA_EVIDENCE_SIGNING_PRIVATE_KEY',
        publicKeyEnv: 'QAIRA_EVIDENCE_SIGNING_PUBLIC_KEY',
        keyId: 'release-2026',
      },
    };
    writeFileSync(configPath, yamlStringify(config));

    delete process.env['QAIRA_EVIDENCE_SIGNING_PRIVATE_KEY'];
    delete process.env['QAIRA_EVIDENCE_SIGNING_PUBLIC_KEY'];
    expect(
      runDoctor({ cwd: tmpDir }).checks.find((c) => c.name === 'Evidence signing'),
    ).toMatchObject({ status: 'fail' });

    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const privatePem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
    const publicPem = publicKey.export({ format: 'pem', type: 'spki' }).toString();
    process.env['QAIRA_EVIDENCE_SIGNING_PRIVATE_KEY'] = privatePem;
    process.env['QAIRA_EVIDENCE_SIGNING_PUBLIC_KEY'] = publicPem;
    const valid = runDoctor({ cwd: tmpDir }).checks.find((c) => c.name === 'Evidence signing');
    expect(valid).toMatchObject({ status: 'ok' });
    expect(valid?.detail).toContain('release-2026');
    expect(valid?.detail).not.toContain(privatePem.trim());

    const wrong = generateKeyPairSync('ed25519').publicKey;
    process.env['QAIRA_EVIDENCE_SIGNING_PUBLIC_KEY'] = wrong
      .export({ format: 'pem', type: 'spki' })
      .toString();
    expect(
      runDoctor({ cwd: tmpDir }).checks.find((c) => c.name === 'Evidence signing'),
    ).toMatchObject({ status: 'fail' });
  });

  it('fails the config.yaml check (not green) when the config is invalid', () => {
    seedProject();
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-test';
    runInit({ cwd: tmpDir, nonInteractive: true });
    // Write an invalid config (mode must be LITE|FULL|TRUST).
    writeFileSync(path.join(tmpDir, '.qaira', 'config.yaml'), 'version: 1\nmode: TURBO\n');
    const r = runDoctor({ cwd: tmpDir });
    const cfg = r.checks.find((c) => c.name === 'config.yaml');
    expect(cfg?.status).toBe('fail');
    expect(r.exitCode).toBe(ExitCode.TOOL_ERROR);
  });

  it('warns when git still tracks .qaira/workflows.db and says how to untrack it', () => {
    seedProject();
    runInit({ cwd: tmpDir, nonInteractive: true });
    const check = (lsFiles: string | null) =>
      runDoctor({ cwd: tmpDir, category: 'storage', gitLsFiles: () => lsFiles }).checks.find(
        (c) => c.id === 'qaira.doctor.storage.database_tracked',
      );
    expect(check('.qaira/workflows.db\n')).toMatchObject({
      status: 'warn',
      remediation: expect.stringContaining('git rm --cached .qaira/workflows.db'),
    });
    expect(check('')?.status).toBe('ok');
    expect(check(null)?.status).toBe('skip');
  });

  it('writes a .qaira/.gitignore that keeps the database out of git', () => {
    seedProject();
    runInit({ cwd: tmpDir, nonInteractive: true });
    const ignore = readFileSync(path.join(tmpDir, '.qaira', '.gitignore'), 'utf-8');
    expect(ignore.split('\n')).toContain('workflows.db');
  });
});

describe('runDoctorFix', () => {
  it('advertises a value-redacted safe fix without changing legacy config during diagnosis', () => {
    seedProject();
    runInit({ cwd: tmpDir, nonInteractive: true });
    const configPath = path.join(tmpDir, '.qaira', 'config.yaml');
    const legacy = 'version: 1\npaths:\n  testDir: private-tests\n';
    writeFileSync(configPath, legacy);

    const result = runDoctor({ cwd: tmpDir, category: 'config' });

    expect(result.checks[0]?.fix).toMatchObject({
      id: 'qaira.doctor.fix.config_migration',
      safety: 'safe-local',
      previewCommand: 'qaira config migrate',
      operationCount: 1,
    });
    expect(JSON.stringify(result.checks[0]?.fix)).not.toContain('private-tests');
    expect(readFileSync(configPath, 'utf-8')).toBe(legacy);
  });

  it('applies only the allowlisted config migration and reruns the selected check', () => {
    seedProject();
    runInit({ cwd: tmpDir, nonInteractive: true });
    const configPath = path.join(tmpDir, '.qaira', 'config.yaml');
    const legacy = 'version: 1\npaths:\n  testDir: legacy-tests\nunknownSetting: preserve-me\n';
    writeFileSync(configPath, legacy);

    const result = runDoctorFix({ cwd: tmpDir, category: 'config' });

    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    expect(result.fixes).toEqual([
      expect.objectContaining({
        id: 'qaira.doctor.fix.config_migration',
        checkId: 'qaira.doctor.config.schema',
        status: 'applied',
        backupPath: `${configPath}.bak`,
      }),
    ]);
    expect(result.checks).toEqual([
      expect.objectContaining({ id: 'qaira.doctor.config.schema', status: 'warn' }),
    ]);
    expect(readFileSync(`${configPath}.bak`, 'utf-8')).toBe(legacy);
    expect(yamlParse(readFileSync(configPath, 'utf-8'))).toMatchObject({
      version: 1,
      testing: { testDir: 'legacy-tests' },
      unknownSetting: 'preserve-me',
    });
  });

  it('does not rewrite invalid config or attempt non-config remediations', () => {
    seedProject();
    runInit({ cwd: tmpDir, nonInteractive: true });
    const configPath = path.join(tmpDir, '.qaira', 'config.yaml');
    const invalid = 'version: 1\nmode: TURBO\n';
    writeFileSync(configPath, invalid);

    const invalidResult = runDoctorFix({ cwd: tmpDir, category: 'config' });
    expect(invalidResult.exitCode).toBe(ExitCode.TOOL_ERROR);
    expect(invalidResult.fixes).toEqual([]);
    expect(readFileSync(configPath, 'utf-8')).toBe(invalid);

    const packageBefore = readFileSync(path.join(tmpDir, 'package.json'), 'utf-8');
    const runnerResult = runDoctorFix({ cwd: tmpDir, category: 'runner' });
    expect(runnerResult.fixes).toEqual([]);
    expect(readFileSync(path.join(tmpDir, 'package.json'), 'utf-8')).toBe(packageBefore);
  });
});

describe('runDoctorDeep', () => {
  it('verifies the Chromium executable that the project Playwright install reports', async () => {
    const binaryPath = path.join(tmpDir, 'browser-cache', 'chromium.exe');
    const moduleDir = path.join(tmpDir, 'node_modules', '@playwright', 'test');
    mkdirSync(path.dirname(binaryPath), { recursive: true });
    mkdirSync(moduleDir, { recursive: true });
    writeFileSync(binaryPath, 'test executable');
    writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'p', devDependencies: { '@playwright/test': '^1.49.0' } }),
    );
    writeFileSync(
      path.join(moduleDir, 'index.js'),
      `module.exports = { chromium: { executablePath: () => ${JSON.stringify(binaryPath)} } };`,
    );

    const result = await runDoctorDeep({ cwd: tmpDir, category: 'runner' });

    expect(result.exitCode).toBe(ExitCode.SUCCESS);
    expect(result.checks.every((check) => check.category === 'runner')).toBe(true);
    expect(result.checks.find((check) => check.name === 'Chromium binary')).toMatchObject({
      id: 'qaira.doctor.runner.chromium_binary',
      severity: 'info',
      status: 'ok',
    });
  });

  it('fails with safe remediation when a declared Chromium executable is missing', async () => {
    const missingPath = path.join(tmpDir, 'browser-cache', 'missing-chromium.exe');
    const moduleDir = path.join(tmpDir, 'node_modules', '@playwright', 'test');
    mkdirSync(moduleDir, { recursive: true });
    writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'p', devDependencies: { '@playwright/test': '^1.49.0' } }),
    );
    writeFileSync(
      path.join(moduleDir, 'index.js'),
      `module.exports = { chromium: { executablePath: () => ${JSON.stringify(missingPath)} } };`,
    );

    const result = await runDoctorDeep({ cwd: tmpDir, category: 'runner' });
    const binary = result.checks.find((check) => check.name === 'Chromium binary');

    expect(result.exitCode).toBe(ExitCode.TOOL_ERROR);
    expect(binary).toMatchObject({ status: 'fail', severity: 'error' });
    expect(binary?.detail).toContain('missing');
    expect(binary?.remediation).toContain('playwright install chromium');
  });

  it('probes enabled valid stdio MCP servers in stable order without calling tools', async () => {
    seedProject();
    runInit({ cwd: tmpDir, nonInteractive: true });
    const storage = Storage.open(path.join(tmpDir, '.qaira', 'workflows.db'));
    try {
      const repo = new McpServersRepository(storage.db);
      for (const [name, enabled] of [
        ['zeta', true],
        ['alpha', true],
        ['disabled', false],
      ] as const) {
        repo.upsert({
          name,
          type: 'stdio',
          command: 'fake-mcp',
          args: [],
          env: { TOKEN: 'deep-probe-secret' },
          enabled,
          installedAt: '2026-08-25T00:00:00.000Z',
        });
      }
      repo.upsert({
        name: 'missing-env',
        type: 'stdio',
        command: 'fake-mcp',
        args: [],
        env: { TOKEN: '$QAIRA_DOCTOR_TEST_ENV_DOES_NOT_EXIST_8271' },
        enabled: true,
        installedAt: '2026-08-25T00:00:00.000Z',
      });
    } finally {
      storage.close();
    }
    const probed: string[] = [];

    const result = await runDoctorDeep(
      { cwd: tmpDir, category: 'integration' },
      {
        probeMcpServer: async (server) => {
          probed.push(server.name);
          if (server.name === 'zeta') throw new Error('deep-probe-secret');
          return 2;
        },
      },
    );
    const deepChecks = result.checks.filter(
      (check) => check.id === 'qaira.doctor.integration.mcp_connectivity',
    );

    expect(probed).toEqual(['alpha', 'zeta']);
    expect(deepChecks.map((check) => check.subject)).toEqual(['alpha', 'missing-env', 'zeta']);
    expect(deepChecks[0]).toMatchObject({
      status: 'ok',
      detail: expect.stringContaining('2 tools'),
    });
    expect(deepChecks[1]).toMatchObject({
      status: 'fail',
      detail: expect.stringContaining('qaira.doctor.mcp_env_missing'),
    });
    expect(deepChecks[2]).toMatchObject({
      status: 'fail',
      detail: 'qaira.doctor.mcp_probe_failed: initialization or tool discovery failed',
      remediation: expect.stringContaining('qaira mcp test "zeta"'),
    });
    expect(result.exitCode).toBe(ExitCode.TOOL_ERROR);
    expect(JSON.stringify(result)).not.toContain('deep-probe-secret');
  });

  it('bounds every MCP probe with the configured timeout', async () => {
    seedProject();
    runInit({ cwd: tmpDir, nonInteractive: true });
    const storage = Storage.open(path.join(tmpDir, '.qaira', 'workflows.db'));
    try {
      new McpServersRepository(storage.db).upsert({
        name: 'hung',
        type: 'stdio',
        command: 'fake-mcp',
        args: [],
        env: {},
        enabled: true,
        installedAt: '2026-08-25T00:00:00.000Z',
      });
    } finally {
      storage.close();
    }

    const startedAt = Date.now();
    const result = await runDoctorDeep(
      { cwd: tmpDir, category: 'integration', timeoutMs: 10 },
      { probeMcpServer: async () => new Promise<number>(() => undefined) },
    );

    expect(Date.now() - startedAt).toBeLessThan(1_000);
    expect(result.checks.find((check) => check.subject === 'hung')).toMatchObject({
      status: 'fail',
      detail: 'qaira.doctor.mcp_timeout: initialization or tool discovery failed',
    });
  });
});

// Defect 5: node:sqlite needs no flag from Node 22.13.0; 22.0–22.12 must fail.
describe('minimum Node version', () => {
  it('accepts 22.13.0 and later, rejects earlier 22.x', () => {
    expect(meetsMinimumNode('22.13.0')).toBe(true);
    expect(meetsMinimumNode('v22.22.0')).toBe(true);
    expect(meetsMinimumNode('24.0.0')).toBe(true);
    expect(meetsMinimumNode('22.12.0')).toBe(false);
    expect(meetsMinimumNode('22.0.0')).toBe(false);
    expect(meetsMinimumNode('20.18.1')).toBe(false);
  });

  it('tells a user on old Node which version they need', () => {
    expect(unsupportedNodeMessage('22.12.0')).toMatch(
      /needs Node 22\.13\.0 or newer \(this is Node 22\.12\.0\)/,
    );
  });

  it('matches engines.node in the root and CLI package.json', () => {
    const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url));
    for (const pkg of ['package.json', 'packages/cli/package.json']) {
      const json = JSON.parse(readFileSync(path.join(repoRoot, pkg), 'utf-8')) as {
        engines?: { node?: string };
      };
      expect(json.engines?.node, pkg).toBe(`>=${MIN_NODE_VERSION}`);
    }
  });
});

// Defect 20: doctor checks that the provider accepts the key, not just that it is set.
describe('doctor live API key check', () => {
  const respond =
    (status: number, body: unknown, headers: Record<string, string> = {}) =>
    async (): Promise<Response> =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json', ...headers },
      });
  const rejected = respond(
    401,
    {
      type: 'error',
      error: { type: 'authentication_error', message: 'invalid x-api-key' },
      request_id: 'req_doc_1',
    },
    { 'request-id': 'req_doc_1' },
  );
  const accepted = respond(200, { data: [], has_more: false });
  const down = async (): Promise<Response> => {
    throw new TypeError('fetch failed');
  };
  const live = (r: Awaited<ReturnType<typeof withProviderKeyCheck>>) =>
    r.checks.find((c) => c.id === 'qaira.doctor.provider.api_key_accepted');

  it('a key the provider rejects fails the check and exits 4', async () => {
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-revoked';
    const r = await withProviderKeyCheck(
      runDoctor({ cwd: tmpDir }),
      { cwd: tmpDir },
      { fetch: rejected },
    );
    expect(live(r)).toMatchObject({
      status: 'fail',
      category: 'provider',
      detail: 'API key rejected by Anthropic (401). Check or rotate ANTHROPIC_API_KEY.',
      requestId: 'req_doc_1',
    });
    expect(r.exitCode).toBe(ExitCode.LLM_ERROR);
  });

  it('an accepted key passes', async () => {
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-good';
    const r = await withProviderKeyCheck(
      runDoctor({ cwd: tmpDir }),
      { cwd: tmpDir },
      { fetch: accepted },
    );
    expect(live(r)).toMatchObject({ status: 'ok' });
    expect(r.exitCode).not.toBe(ExitCode.LLM_ERROR);
  });

  // v0.6: the configured model must be available to the key (roadmap 6.2).
  it('a model the key cannot use fails the model check and exits 4', async () => {
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-good';
    const byUrl = async (input: unknown): Promise<Response> => {
      const url = String(input instanceof Request ? input.url : input);
      return /\/models\/[^/?]+/u.test(url)
        ? new Response(
            JSON.stringify({ type: 'error', error: { type: 'not_found_error', message: 'nope' } }),
            { status: 404, headers: { 'content-type': 'application/json' } },
          )
        : new Response(JSON.stringify({ data: [], has_more: false }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
    };
    const r = await withProviderKeyCheck(
      runDoctor({ cwd: tmpDir }),
      { cwd: tmpDir },
      { fetch: byUrl },
    );
    expect(live(r)).toMatchObject({ status: 'ok' });
    const model = r.checks.find((c) => c.id === 'qaira.doctor.provider.model');
    expect(model).toMatchObject({ status: 'fail', category: 'provider' });
    expect(model?.detail).toMatch(/is not available from Anthropic/);
    expect(model?.remediation).toMatch(/qaira config set llm\.model/);
    expect(r.exitCode).toBe(ExitCode.LLM_ERROR);
  });

  it('an unreachable provider is a warning, not a failure', async () => {
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-good';
    const base = runDoctor({ cwd: tmpDir });
    const r = await withProviderKeyCheck(base, { cwd: tmpDir }, { fetch: down });
    expect(live(r)).toMatchObject({ status: 'warn' });
    expect(live(r)?.detail).toMatch(/could not reach Anthropic/);
    expect(r.exitCode).toBe(base.exitCode);
  });

  it('--offline makes no call', async () => {
    process.env['ANTHROPIC_API_KEY'] = 'sk-ant-good';
    const fetch = vi.fn(rejected);
    const base = runDoctor({ cwd: tmpDir });
    const r = await withProviderKeyCheck(base, { cwd: tmpDir, offline: true }, { fetch });
    expect(fetch).not.toHaveBeenCalled();
    expect(live(r)).toBeUndefined();
    expect(r).toEqual(base);
  });

  it('skips the call when no key is set', async () => {
    delete process.env['ANTHROPIC_API_KEY'];
    const fetch = vi.fn(rejected);
    const r = await withProviderKeyCheck(runDoctor({ cwd: tmpDir }), { cwd: tmpDir }, { fetch });
    expect(fetch).not.toHaveBeenCalled();
    expect(live(r)).toMatchObject({ status: 'skip' });
  });
});

// Defect 9d: doctor checks that runner packages are installed, not just declared,
// and that the Chromium binary Playwright needs exists — without --deep.
describe('doctor runner installation checks', () => {
  function declare(deps: Record<string, string>): void {
    writeFileSync(
      path.join(tmpDir, 'package.json'),
      JSON.stringify({ name: 'p', devDependencies: deps }),
    );
  }
  const find = (r: ReturnType<typeof runDoctor>, name: string) =>
    r.checks.find((c) => c.name === name);

  it('a missing browser binary fails with the install hint', () => {
    declare({ '@playwright/test': '^1.56.0' });
    installFakePlaywright(path.join(tmpDir, 'browser-cache', 'missing-chromium.exe'), false);
    const r = runDoctor({ cwd: tmpDir, category: 'runner' });
    expect(find(r, 'Chromium binary')).toMatchObject({
      id: 'qaira.doctor.runner.chromium_binary',
      status: 'fail',
      severity: 'error',
    });
    expect(find(r, 'Chromium binary')?.detail).toContain('missing');
    expect(find(r, 'Chromium binary')?.remediation).toContain('npx playwright install chromium');
    expect(r.exitCode).toBe(ExitCode.TOOL_ERROR);
  });

  it('an installed browser passes', () => {
    declare({ '@playwright/test': '^1.56.0' });
    installFakePlaywright(path.join(tmpDir, 'browser-cache', 'chromium.exe'), true);
    const r = runDoctor({ cwd: tmpDir, category: 'runner' });
    expect(find(r, 'Playwright')).toMatchObject({ status: 'ok' });
    expect(find(r, 'Chromium binary')).toMatchObject({ status: 'ok' });
  });

  it('@playwright/test declared but not installed fails and points at install', () => {
    declare({ '@playwright/test': '^1.56.0' });
    const r = runDoctor({ cwd: tmpDir, category: 'runner', isPackageInstalled: () => false });
    expect(find(r, 'Playwright')).toMatchObject({ status: 'fail' });
    expect(find(r, 'Playwright')?.detail).toMatch(/declared .* but not installed/);
    expect(find(r, 'Playwright')?.remediation).toMatch(/npm install/);
    // No second failure for the browser when the package itself is missing.
    expect(find(r, 'Chromium binary')).toMatchObject({ status: 'skip' });
  });

  it('@axe-core/playwright declared but not installed is a warning with an install hint', () => {
    declare({ '@axe-core/playwright': '^4.10.0' });
    const r = runDoctor({ cwd: tmpDir, category: 'runner', isPackageInstalled: () => false });
    expect(find(r, 'axe-core (a11y)')).toMatchObject({ status: 'warn' });
    expect(find(r, 'axe-core (a11y)')?.detail).toMatch(/declared .* but not installed/);
  });

  it('@axe-core/playwright declared and installed is ok', () => {
    declare({ '@axe-core/playwright': '^4.10.0' });
    const axeDir = path.join(tmpDir, 'node_modules', '@axe-core', 'playwright');
    mkdirSync(axeDir, { recursive: true });
    writeFileSync(path.join(axeDir, 'index.js'), 'module.exports = {};');
    const r = runDoctor({ cwd: tmpDir, category: 'runner' });
    expect(find(r, 'axe-core (a11y)')).toMatchObject({ status: 'ok' });
    expect(find(r, 'axe-core (a11y)')?.detail).toMatch(/installed/);
  });
});

// v0.6 recovery: doctor points at workflows no process is running.
describe('runDoctor — abandoned workflows', () => {
  function seedWorkflow(status: string, minutesAgo: number): void {
    const storage = Storage.open(path.join(tmpDir, '.qaira', 'workflows.db'));
    try {
      const at = new Date(Date.now() - minutesAgo * 60_000).toISOString();
      storage.db
        .prepare(
          `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
           VALUES (?, 'test', '{}', 'design', 'LITE', ?, ?, ?)`,
        )
        .run(
          `01WF${status.toUpperCase()}${minutesAgo}`.padEnd(26, '0').slice(0, 26),
          status,
          at,
          at,
        );
    } finally {
      storage.close();
    }
  }

  it('warns with the history command that lists them', () => {
    seedProject();
    runInit({ cwd: tmpDir, nonInteractive: true });
    seedWorkflow('running', 45);
    const check = runDoctor({ cwd: tmpDir }).checks.find(
      (c) => c.id === 'qaira.doctor.storage.workflows',
    );
    expect(check).toMatchObject({ status: 'warn', category: 'storage' });
    expect(check?.detail).toMatch(/1 abandoned workflow/);
    expect(check?.remediation).toMatch(/qaira history --status abandoned/);
  });

  it('is ok when every running workflow is active', () => {
    seedProject();
    runInit({ cwd: tmpDir, nonInteractive: true });
    seedWorkflow('running', 1);
    const check = runDoctor({ cwd: tmpDir }).checks.find(
      (c) => c.id === 'qaira.doctor.storage.workflows',
    );
    expect(check?.status).toBe('ok');
  });
});

// v0.6: the project's fixtures module (`testing.fixtures`), reported only when set.
describe('doctor — test fixtures', () => {
  const FIXTURES = `import { test as base, expect } from '@playwright/test';
type Args = Parameters<Parameters<typeof base>[1]>[0];
export const test = base as unknown as (
  title: string,
  body: (args: Args & { loggedInPage: Args['page'] }) => unknown,
) => void;
export { expect };
`;
  function configure(fixtures: string): void {
    runInit({ cwd: tmpDir, nonInteractive: true, force: true });
    const configPath = path.join(tmpDir, '.qaira', 'config.yaml');
    const config = yamlParse(readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
    config['testing'] = { ...(config['testing'] as object), fixtures };
    writeFileSync(configPath, yamlStringify(config));
  }

  it('is not reported when no fixtures module is configured', () => {
    runInit({ cwd: tmpDir, nonInteractive: true, force: true });
    const ids = runDoctor({ cwd: tmpDir }).checks.map((check) => check.id);
    expect(ids).not.toContain('qaira.doctor.config.fixtures');
  });

  it('fails a configured module that does not exist', () => {
    configure('tests/missing.ts');
    const check = runDoctor({ cwd: tmpDir, category: 'config' }).checks.find(
      (c) => c.id === 'qaira.doctor.config.fixtures',
    );
    expect(check).toMatchObject({ status: 'fail', category: 'config' });
    expect(check?.remediation).toContain('testing.fixtures');
  });

  it('reads the fixtures with --deep', async () => {
    configure('tests/fixtures.ts');
    installPlaywrightTypeFixture(tmpDir);
    mkdirSync(path.join(tmpDir, 'tests'), { recursive: true });
    writeFileSync(path.join(tmpDir, 'tests', 'fixtures.ts'), FIXTURES);
    const result = await runDoctorDeep({ cwd: tmpDir, category: 'config' });
    const checks = result.checks.filter((c) => c.id === 'qaira.doctor.config.fixtures');
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ status: 'ok' });
    expect(checks[0]?.detail).toContain('loggedInPage');
  });

  it('checks the helper modules when some are set', () => {
    runInit({ cwd: tmpDir, nonInteractive: true, force: true });
    const configPath = path.join(tmpDir, '.qaira', 'config.yaml');
    const config = yamlParse(readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
    config['testing'] = { ...(config['testing'] as object), helpers: ['tests/pages/login.ts'] };
    writeFileSync(configPath, yamlStringify(config));
    const find = () =>
      runDoctor({ cwd: tmpDir, category: 'config' }).checks.find(
        (c) => c.id === 'qaira.doctor.config.helpers',
      );
    expect(find()).toMatchObject({ status: 'fail', category: 'config' });
    expect(find()?.detail).toContain('tests/pages/login.ts');
    mkdirSync(path.join(tmpDir, 'tests', 'pages'), { recursive: true });
    writeFileSync(path.join(tmpDir, 'tests', 'pages', 'login.ts'), 'export const x = 1;\n');
    expect(find()).toMatchObject({ status: 'ok' });
  });

  it('checks the grounding storage state when one is set', () => {
    runInit({ cwd: tmpDir, nonInteractive: true, force: true });
    const configPath = path.join(tmpDir, '.qaira', 'config.yaml');
    const config = yamlParse(readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
    config['testing'] = { ...(config['testing'] as object), groundStorageState: 'auth.json' };
    writeFileSync(configPath, yamlStringify(config));
    const find = () =>
      runDoctor({ cwd: tmpDir, category: 'config' }).checks.find(
        (c) => c.id === 'qaira.doctor.config.ground_storage_state',
      );
    expect(find()).toMatchObject({ status: 'fail', category: 'config' });
    expect(find()?.remediation).toContain('testing.groundStorageState');
    writeFileSync(path.join(tmpDir, 'auth.json'), JSON.stringify({ cookies: [], origins: [] }));
    expect(find()).toMatchObject({ status: 'ok' });
  });
});
