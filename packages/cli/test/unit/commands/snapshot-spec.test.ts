/**
 * Defect 8: the snapshot spec format is documented where users look (help,
 * README), `snapshot init-spec` writes a starter file, and `snapshot check
 * --help` explains its exit codes instead of pointing at an internal doc.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as yamlParse, stringify as yamlStringify } from 'yaml';
import type { Command } from 'commander';
import { Storage } from '@qaira/runtime';
import { VisualSnapshot } from '@qaira/shared';
import { runInit } from '../../../src/commands/init.js';
import {
  loadSnapshotSpec,
  runSnapshotCapture,
  runSnapshotInitSpec,
} from '../../../src/commands/snapshot.js';
import { ExitCode } from '../../../src/exit-codes.js';
import { buildProgram } from '../../../src/index.js';
import { SNAPSHOT_SPEC_EXAMPLE, SNAPSHOT_SPEC_HELP } from '../../../src/snapshot-spec.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const stubScript = path.resolve(
  here,
  '../../../../runtime/test/fixtures/visual/stub-screenshot.mjs',
);

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-snap-spec-'));
  runInit({ cwd: tmpDir, nonInteractive: true, force: true });
});
afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function setConfig(patch: Record<string, unknown>): void {
  const cfgPath = path.join(tmpDir, '.qaira', 'config.yaml');
  const cfg = (yamlParse(readFileSync(cfgPath, 'utf-8')) ?? {}) as Record<string, unknown>;
  writeFileSync(cfgPath, yamlStringify({ ...cfg, ...patch }));
}

function helpOf(...names: string[]): string {
  let cmd: Command = buildProgram();
  for (const name of names) cmd = cmd.commands.find((c) => c.name() === name)!;
  let out = '';
  cmd.configureOutput({ writeOut: (s) => (out += s), writeErr: (s) => (out += s) });
  cmd.outputHelp();
  return out;
}

/** The JSON object printed in the help text, parsed. */
function exampleFromHelp(help: string): { snapshots: unknown[] } {
  const start = help.indexOf('{ "snapshots"');
  const end = help.indexOf('] }', start) + 3;
  return JSON.parse(help.slice(start, end).replace(/\s+/g, ' ')) as { snapshots: unknown[] };
}

describe('snapshot spec format in the help', () => {
  it('the example in `snapshot capture --help` parses with the VisualSnapshot schema', () => {
    const help = helpOf('snapshot', 'capture');
    expect(help).toContain(SNAPSHOT_SPEC_HELP.trim().split('\n')[0]!);
    const example = exampleFromHelp(help);
    expect(example).toEqual(SNAPSHOT_SPEC_EXAMPLE);
    for (const s of example.snapshots) expect(() => VisualSnapshot.parse(s)).not.toThrow();
  });

  it('a file holding the help example is accepted by snapshot capture', () => {
    const file = path.join(tmpDir, 'example.json');
    writeFileSync(file, JSON.stringify(SNAPSHOT_SPEC_EXAMPLE));
    expect(loadSnapshotSpec(file).snapshots).toHaveLength(1);
  });

  it('`snapshot check --help` explains exit codes 0/1/2 without an internal reference', () => {
    const help = helpOf('snapshot', 'check');
    expect(help).not.toContain('§');
    expect(help).toMatch(/0\b.*no visual differences/i);
    expect(help).toMatch(/1\b.*regression/i);
    expect(help).toMatch(/2\b.*review/i);
  });
});

describe('qaira snapshot init-spec', () => {
  const quiet = (): (() => void) => {
    const spy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    return () => spy.mockRestore();
  };

  it('writes a starter spec using the configured viewports', async () => {
    setConfig({
      visual: {
        viewports: [
          { name: 'desktop', width: 1280, height: 800 },
          { name: 'tablet', width: 768, height: 1024 },
        ],
      },
    });
    const restore = quiet();
    try {
      const result = await runSnapshotInitSpec({ cwd: tmpDir });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.path).toBe(path.join(tmpDir, 'visual-spec.json'));
    } finally {
      restore();
    }
    const spec = loadSnapshotSpec(path.join(tmpDir, 'visual-spec.json'));
    expect(spec.snapshots).toHaveLength(1);
    expect(spec.snapshots[0]!.viewports).toEqual(['desktop', 'tablet']);
  });

  it('writes to the given path and refuses to overwrite without --force', async () => {
    const restore = quiet();
    try {
      const first = await runSnapshotInitSpec({ cwd: tmpDir, path: 'specs/home.json' });
      expect(first.exitCode).toBe(ExitCode.SUCCESS);
      expect(existsSync(path.join(tmpDir, 'specs', 'home.json'))).toBe(true);
      writeFileSync(path.join(tmpDir, 'specs', 'home.json'), '{"mine":true}');
      const again = await runSnapshotInitSpec({ cwd: tmpDir, path: 'specs/home.json' });
      expect(again.exitCode).toBe(ExitCode.USER_ERROR);
      expect(again.error?.code).toBe('qaira.snapshot_init_spec.exists');
      expect(readFileSync(path.join(tmpDir, 'specs', 'home.json'), 'utf-8')).toBe('{"mine":true}');
      const forced = await runSnapshotInitSpec({
        cwd: tmpDir,
        path: 'specs/home.json',
        force: true,
      });
      expect(forced.exitCode).toBe(ExitCode.SUCCESS);
    } finally {
      restore();
    }
  });
});

describe('snapshot capture uses the configured viewports', () => {
  it('captures a viewport defined only in config', async () => {
    setConfig({
      app: { baseUrl: 'https://example.com' },
      visual: { viewports: [{ name: 'tablet', width: 768, height: 1024 }] },
    });
    const spec = path.join(tmpDir, 'spec.json');
    writeFileSync(
      spec,
      JSON.stringify({
        snapshots: [{ ...SNAPSHOT_SPEC_EXAMPLE.snapshots[0], viewports: ['tablet'] }],
      }),
    );
    const storage = Storage.open(path.join(tmpDir, '.qaira', 'workflows.db'), {
      skipMigrations: true,
    });
    const restore = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runSnapshotCapture({
        cwd: tmpDir,
        storage,
        spec,
        command: ['node', stubScript],
      });
      expect(result.error).toBeUndefined();
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(result.capture?.baselines.map((b) => b.viewport)).toEqual(['tablet']);
    } finally {
      restore.mockRestore();
      storage.close();
    }
  });
});
