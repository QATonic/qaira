import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.resolve(__dirname, '..', '..');
const builtCli = path.resolve(cliRoot, 'dist', 'index.js');
let pkgVersion: string;

beforeAll(() => {
  // Build the CLI once before subprocess tests; tests exercise the produced
  // bin entry to confirm the bundle (with shebang + dist/templates/) works.
  if (!existsSync(builtCli)) {
    const result = spawnSync('pnpm', ['run', 'build'], {
      cwd: cliRoot,
      stdio: 'inherit',
      shell: true,
    });
    if (result.status !== 0) throw new Error(`pnpm run build failed (status ${result.status})`);
  }
  pkgVersion = (
    JSON.parse(readFileSync(path.resolve(cliRoot, 'package.json'), 'utf-8')) as {
      version: string;
    }
  ).version;
});

let workDir: string;
beforeAll(() => {
  workDir = mkdtempSync(path.join(tmpdir(), 'qaira-cli-e2e-'));
});
afterAll(() => {
  rmSync(workDir, { recursive: true, force: true });
});

function runCli(
  args: string[],
  cwd: string = workDir,
): {
  status: number | null;
  stdout: string;
  stderr: string;
} {
  const result = spawnSync(process.execPath, [builtCli, ...args], {
    cwd,
    encoding: 'utf-8',
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

describe('qaira CLI (subprocess against built dist)', () => {
  it('--version prints the package version and exits 0', () => {
    const r = runCli(['--version']);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(pkgVersion);
  });

  it('--help lists init and doctor commands', () => {
    const r = runCli(['--help']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('init');
    expect(r.stdout).toContain('doctor');
  });

  it('evidence help exposes the portable bundle lifecycle', () => {
    const r = runCli(['evidence', '--help']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('export');
    expect(r.stdout).toContain('pack');
    expect(r.stdout).toContain('import');
    expect(r.stdout).toContain('verify');
  });

  it('init then doctor end-to-end on a temp project', () => {
    writeFileSync(path.join(workDir, 'package.json'), JSON.stringify({ name: 'e2e' }), 'utf-8');

    const initR = runCli(['init', '--non-interactive']);
    expect(initR.status).toBe(0);
    expect(existsSync(path.join(workDir, '.qaira', 'workflows.db'))).toBe(true);

    const docR = runCli(['doctor']);
    expect(docR.status).toBe(0);
    // The temp project has no @playwright/test installed and the test
    // env most likely has no ANTHROPIC_API_KEY exported, so doctor
    // expects to warn on both. Either we got "All systems go" (env
    // happens to satisfy both) OR a warnings footer — both prove the
    // command ran end-to-end and exited 0.
    expect(docR.stdout).toMatch(/All systems go|Setup complete with \d+ warning/);
  });

  it('loads a named profile and reports a CLI override as the winning source', () => {
    const profilesDir = path.join(workDir, '.qaira', 'profiles');
    mkdirSync(profilesDir, { recursive: true });
    writeFileSync(path.join(profilesDir, 'ci.yaml'), 'mode: FULL\n');

    const result = runCli([
      '--profile',
      'ci',
      '--mode',
      'TRUST',
      '--json',
      'config',
      'explain',
      'mode',
    ]);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('TRUST');
    expect(result.stdout).toContain('CLI flags');
  });

  it('previews and explicitly applies a config migration through the built CLI', () => {
    const configPath = path.join(workDir, '.qaira', 'config.yaml');
    const legacy = 'version: 1\npaths:\n  testDir: legacy-tests\n';
    writeFileSync(configPath, legacy);

    const preview = runCli(['config', 'migrate']);
    expect(preview.status).toBe(0);
    expect(preview.stdout).toContain('no files changed');
    expect(preview.stdout).toContain('paths.testDir');
    expect(readFileSync(configPath, 'utf-8')).toBe(legacy);

    const applied = runCli(['config', 'migrate', '--write']);
    expect(applied.status).toBe(0);
    expect(applied.stdout).toContain('applied 1 configuration migration operation');
    expect(readFileSync(`${configPath}.bak`, 'utf-8')).toBe(legacy);
    expect(readFileSync(configPath, 'utf-8')).toContain('testDir: legacy-tests');
    expect(readFileSync(configPath, 'utf-8')).not.toContain('paths:');
  });

  it('applies only the allowlisted Doctor fix through the built CLI', () => {
    const configPath = path.join(workDir, '.qaira', 'config.yaml');
    writeFileSync(configPath, 'version: 1\ntest:\n  domainSensitivity: regulated\n');

    const result = runCli(['doctor', '--fix', '--category', 'config']);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('qaira.doctor.fix.config_migration');
    expect(result.stdout).toContain('Applied 1 configuration migration operation');
    expect(readFileSync(configPath, 'utf-8')).toContain('domainSensitivity: regulated');
    expect(readFileSync(configPath, 'utf-8')).not.toContain('test:');
    expect(existsSync(`${configPath}.bak.1`)).toBe(true);
  });
});
