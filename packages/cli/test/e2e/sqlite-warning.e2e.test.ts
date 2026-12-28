/**
 * Defect 5: on Node 22 a command that opens the Qaira database printed
 * "ExperimentalWarning: SQLite is an experimental feature …" plus a stack
 * trace in the middle of its output.
 *
 * Node 24 no longer emits that warning, so the CLI is spawned with a preload
 * that emits it exactly when `node:sqlite` is first loaded, as Node 22 does.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const cliRoot = path.resolve(here, '..', '..');
const builtCli = path.resolve(cliRoot, 'dist', 'index.js');
const node22Shim = path.resolve(here, '..', 'fixtures', 'node', 'sqlite-experimental-warning.cjs');
const mcpFixture = path.resolve(here, '..', 'fixtures', 'mcp', 'doctor-server.mjs');

beforeAll(() => {
  if (!existsSync(builtCli)) {
    const r = spawnSync('pnpm', ['run', 'build'], { cwd: cliRoot, stdio: 'inherit', shell: true });
    if (r.status !== 0) throw new Error(`pnpm run build failed (status ${r.status})`);
  }
}, 120_000);

let workDir: string;
beforeEach(() => {
  workDir = mkdtempSync(path.join(tmpdir(), 'qaira-sqlite-warning-'));
  writeFileSync(path.join(workDir, 'package.json'), JSON.stringify({ name: 'qaira-e2e' }));
});
afterEach(() => {
  rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function runCli(args: string[]): { status: number | null; output: string } {
  const r = spawnSync(process.execPath, ['--require', node22Shim, builtCli, ...args], {
    cwd: workDir,
    encoding: 'utf-8',
  });
  return { status: r.status, output: `${r.stdout}\n${r.stderr}` };
}

describe('node:sqlite ExperimentalWarning', () => {
  it('the preload really emits the warning (the test exercises the filter)', () => {
    const r = spawnSync(
      process.execPath,
      ['--require', node22Shim, '-e', "require('node:sqlite')"],
      { encoding: 'utf-8' },
    );
    expect(r.stderr).toContain('ExperimentalWarning: SQLite is an experimental feature');
  });

  it('a command that opens the database prints no ExperimentalWarning and no stack', () => {
    expect(runCli(['init', '--non-interactive']).status).toBe(0);
    expect(runCli(['mcp', 'add', 'fixture', process.execPath, '--arg', mcpFixture]).status).toBe(0);
    // `mcp test` opens the database and then waits on a real server process,
    // so Node delivers the warning before the command exits. (Commands that
    // finish without real I/O exit before Node prints any warning.)
    const r = runCli(['mcp', 'test', 'fixture']);
    expect(r.status).toBe(0);
    expect(r.output).not.toContain('ExperimentalWarning');
    expect(r.output).not.toMatch(/^\s+at /m);
  });

  it('no child-process script Qaira spawns loads node:sqlite', () => {
    // These run as separate Node processes (page capture, screenshots, axe,
    // xray). If one ever loaded node:sqlite it would need the same filter.
    const runtimeSrc = path.resolve(cliRoot, '..', 'runtime', 'src');
    const scripts = readdirSync(runtimeSrc, { recursive: true, encoding: 'utf-8' }).filter((f) =>
      /[\\/]scripts[\\/][^\\/]+\.mjs$/.test(f),
    );
    expect(scripts.length).toBeGreaterThan(0);
    for (const rel of scripts) {
      const text = readFileSync(path.join(runtimeSrc, rel), 'utf-8');
      expect(text, rel).not.toMatch(/node:sqlite|@qaira\//);
    }
  });
});
