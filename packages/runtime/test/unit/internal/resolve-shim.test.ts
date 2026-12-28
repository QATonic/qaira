/**
 * Tests for the B1 spawn-resolver. Most of the cross-platform logic
 * is Windows-only and exercised by the actual integration tests
 * (playwright-adapter, page-capture, snapshot-{capture,check}).
 * Here we lock in:
 *   - POSIX pass-through (bin/args unchanged on non-win32).
 *   - spawnShellOption() always returns false post-B1.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveSpawn, spawnShellOption } from '../../../src/internal/resolve-shim.js';

describe('resolveSpawn', () => {
  it('returns bin/args unchanged on POSIX platforms', () => {
    if (process.platform === 'win32') return; // covered by integration tests
    const r = resolveSpawn('npx', ['playwright', 'test']);
    expect(r.bin).toBe('npx');
    expect(r.args).toEqual(['playwright', 'test']);
  });

  it('preserves arg ordering', () => {
    const r = resolveSpawn('node', ['--input-type=module', '-e', 'console.log(1)']);
    expect(r.args[0]).toBe('--input-type=module');
    expect(r.args[1]).toBe('-e');
    expect(r.args[2]).toBe('console.log(1)');
  });

  it('handles an empty args array', () => {
    const r = resolveSpawn('node', []);
    expect(r.args).toEqual([]);
  });
});

describe('spawnShellOption (deprecated)', () => {
  it('always returns false post-B1 (was: process.platform === "win32")', () => {
    expect(spawnShellOption()).toBe(false);
  });
});

describe('resolveSpawn — Windows-only behavior', () => {
  it('on Windows: resolves bare "node" to a .exe + wraps a .cmd in cmd.exe /c', () => {
    if (process.platform !== 'win32') return;
    const node = resolveSpawn('node', ['--version']);
    // node.exe is on PATH; result should be the resolved absolute path
    // (not wrapped in cmd.exe — only .cmd/.bat get the cmd.exe wrap).
    expect(node.bin).toMatch(/node\.exe$/i);
    expect(node.args).toEqual(['--version']);

    const npx = resolveSpawn('npx', ['--version']);
    // npx exists as both an extensionless shell script AND npx.cmd.
    // The resolver MUST prefer the .cmd (the bug fix from the live
    // E2E run): otherwise spawning the extensionless one with
    // shell:false fails with ENOENT under Node on Windows.
    expect(npx.bin.toLowerCase()).toBe('cmd.exe');
    expect(npx.args.slice(0, 3)).toEqual(['/d', '/s', '/c']);
    expect(String(npx.args[3])).toMatch(/npx\.cmd.*--version/i);
    expect(npx.windowsVerbatimArguments).toBe(true);
  });

  it('on Windows: passes arguments with spaces and cmd metacharacters to a .cmd shim intact (live finding O3)', () => {
    if (process.platform !== 'win32') return;
    const dir = mkdtempSync(path.join(tmpdir(), 'qaira shim '));
    try {
      writeFileSync(
        path.join(dir, 'echo.js'),
        'process.stdout.write(JSON.stringify(process.argv.slice(2)));',
        'utf-8',
      );
      // The same shape as npm's npx.cmd: the batch file re-expands %*.
      const shim = path.join(dir, 'echo.cmd');
      writeFileSync(shim, '@"node" "%~dp0echo.js" %*\r\n', 'utf-8');
      const args = [
        '-g',
        'user can log in',
        'a|b & c',
        'say "hi"',
        '50% (done)!',
        'C:\\dir with space\\',
        '^caret',
        '',
      ];
      const r = resolveSpawn(shim, args);
      const out = spawnSync(r.bin, [...r.args], {
        encoding: 'utf8',
        shell: false,
        windowsVerbatimArguments: r.windowsVerbatimArguments,
      });
      expect(out.status).toBe(0);
      expect(JSON.parse(out.stdout)).toEqual(args);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
