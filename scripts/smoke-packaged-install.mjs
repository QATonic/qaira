#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(scriptDir, '..');
const cliDir = path.join(repoRoot, 'packages', 'cli');
const restoreManifestScript = path.join(cliDir, 'scripts', 'strip-workspace-deps.mjs');
const packageJson = JSON.parse(readFileSync(path.join(cliDir, 'package.json'), 'utf8'));
const npmExecutable = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const tempRoot = mkdtempSync(path.join(tmpdir(), 'qaira-package-smoke-'));

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) {
    process.stderr.write(result.stdout ?? '');
    process.stderr.write(result.stderr ?? '');
    throw new Error(`${command} ${args.join(' ')} exited ${result.status ?? 'without status'}`);
  }
  return (result.stdout ?? '').trim();
}

function runNpm(args, cwd) {
  if (process.platform === 'win32') {
    const command = [npmExecutable, ...args]
      .map((arg) => (/\s/.test(arg) ? `"${arg.replaceAll('"', '""')}"` : arg))
      .join(' ');
    return run(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', command], cwd);
  }
  return run(npmExecutable, args, cwd);
}

function runInstalledBin(binPath, args, cwd) {
  if (process.platform === 'win32') {
    const powershell = path.join(
      process.env.SystemRoot ?? 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
    const command = `& '${`${binPath}.cmd`.replaceAll("'", "''")}' ${args.join(' ')}`;
    return run(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], cwd);
  }
  return run(binPath, args, cwd);
}

try {
  const tarballName = runNpm(['pack', '--silent', '--pack-destination', tempRoot], cliDir)
    .split(/\r?\n/)
    .at(-1);
  if (!tarballName) throw new Error('npm pack did not return a tarball name');

  const projectDir = path.join(tempRoot, 'consumer');
  mkdirSync(projectDir);
  runNpm(['init', '-y'], projectDir);
  runNpm(
    ['install', '--ignore-scripts', '--no-audit', '--no-fund', path.join(tempRoot, tarballName)],
    projectDir,
  );

  const binPath = path.join(projectDir, 'node_modules', '.bin', 'qaira');
  const version = runInstalledBin(binPath, ['--version'], projectDir);
  if (version !== packageJson.version) {
    throw new Error(
      `installed --version returned ${JSON.stringify(version)}; expected ${packageJson.version}`,
    );
  }

  const help = runInstalledBin(binPath, ['--help'], projectDir);
  if (!help.includes('Usage: qaira')) throw new Error('installed --help did not print Qaira usage');

  runInstalledBin(binPath, ['init', '--non-interactive'], projectDir);
  const schemaDir = path.join(projectDir, 'node_modules', packageJson.name, 'dist', 'schemas');
  for (const name of ['config-v1.schema.json', 'config-layer-v1.schema.json']) {
    const installed = JSON.parse(readFileSync(path.join(schemaDir, name), 'utf8'));
    const initialized = JSON.parse(readFileSync(path.join(projectDir, '.qaira', name), 'utf8'));
    const published = JSON.parse(
      readFileSync(path.join(repoRoot, 'docs', 'schemas', name), 'utf8'),
    );
    if (!isDeepStrictEqual(installed, published) || !isDeepStrictEqual(initialized, published)) {
      throw new Error(`Packaged/init schema ${name} does not match the published contract`);
    }
  }
  runInstalledBin(binPath, ['config', 'set', 'mode', 'FULL'], projectDir);
  const configText = readFileSync(path.join(projectDir, '.qaira', 'config.yaml'), 'utf8');
  if (!configText.startsWith('# yaml-language-server: $schema=./config-v1.schema.json\n')) {
    throw new Error('Installed init/config set lost the offline schema association');
  }
  runInstalledBin(binPath, ['config', 'validate'], projectDir);

  // The validation worker must ship and resolve its chunks and `typescript` from the
  // installed package: run it on a one-file batch. Without @playwright/test installed it
  // still returns a report (missing Playwright types), which proves the compiler ran.
  const workerPath = path.join(
    projectDir,
    'node_modules',
    packageJson.name,
    'dist',
    'validation',
    'worker.js',
  );
  const probe = `
    const { fork } = require('node:child_process');
    const worker = fork(process.argv[1], [], { execArgv: [], serialization: 'advanced' });
    let replied = false;
    worker.once('message', (reply) => { replied = true; console.log(JSON.stringify(reply)); });
    worker.once('error', (error) => { console.error(error); process.exit(1); });
    worker.once('exit', (code) => { if (!replied) { console.error('worker exited', code); process.exit(1); } });
    worker.send({
      cwd: process.cwd(), testDir: 'tests',
      files: [{ path: 'tests/a.spec.ts', kind: 'spec',
        contents: "import { test, expect } from '@playwright/test';\\ntest('a', async ({ page }) => { await expect(page).toHaveURL('/'); });\\n" }],
    });`;
  const reply = JSON.parse(run(process.execPath, ['-e', probe, workerPath], projectDir));
  if (reply.ok !== true || reply.report?.profile !== 'playwright-strict-v1') {
    throw new Error(
      `Installed validation worker did not return a report: ${JSON.stringify(reply)}`,
    );
  }

  process.stdout.write(`Packaged install smoke passed on ${process.platform}: v${version}\n`);
} finally {
  // npm skips postpack when pack fails, so restore explicitly as a backstop.
  // The restore command is idempotent after a successful postpack.
  run(process.execPath, [restoreManifestScript, '--restore'], cliDir);
  rmSync(tempRoot, { recursive: true, force: true });
}
