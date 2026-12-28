/**
 * Live test H3: the root program's `--workflow` and `--mode` swallowed the
 * subcommand options of the same name (Commander parses root options anywhere
 * on the line), so `qaira test --workflow <id>` silently started a new,
 * paid workflow, `init --mode FULL` wrote LITE and `evidence export
 * --workflow <id>` always said the option was missing.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildProgram } from '../../src/index.js';

const builtCli = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
const FAKE = '01JZZZZZZZZZZZZZZZZZZZZZZZ';
let cwd: string;

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'qaira-collide-'));
});
afterEach(() => {
  rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function runCli(args: string[]) {
  const r = spawnSync(process.execPath, [builtCli, ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      // Present but never used: every case stops before a model call.
      ANTHROPIC_API_KEY: 'sk-ant-test-not-a-real-key',
      QAIRA_PROFILE: '',
      QAIRA_ORG_CONFIG: '',
      QAIRA_CONFIG_OVERRIDES: '',
    },
  });
  return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
}

function init(extra: string[] = []) {
  return runCli(['init', '--non-interactive', ...extra]);
}

describe('subcommand options that share a name with a root option', () => {
  it('init --mode FULL writes FULL', () => {
    expect(init(['--mode', 'FULL']).status).toBe(0);
    expect(readFileSync(path.join(cwd, '.qaira', 'config.yaml'), 'utf8')).toMatch(/^mode: FULL$/m);
  });

  it('init --mode with an invalid value is a user error', () => {
    const r = init(['--mode', 'BOGUS']);
    expect(r.status).toBe(1);
    expect(r.out).toMatch(/BOGUS/);
  });

  it('test --workflow <unknown id> reports the id instead of starting a new workflow', () => {
    expect(init().status).toBe(0);
    const r = runCli(['test', 'login works', '--workflow', FAKE]);
    expect(r.status).toBe(1);
    expect(r.out).toContain(FAKE);
    expect(r.out).toMatch(/not found/i);
  });

  it('run --workflow <unknown id> reports the id', () => {
    expect(init().status).toBe(0);
    const r = runCli(['run', '--workflow', FAKE]);
    expect(r.status).toBe(1);
    expect(r.out).toContain(FAKE);
  });

  it('evidence export --workflow <id> receives the id', () => {
    expect(init().status).toBe(0);
    const r = runCli(['evidence', 'export', '--workflow', FAKE]);
    expect(r.out).not.toMatch(/required option/i);
    expect(r.out).toContain(FAKE);
  });

  it('the global form before the subcommand still works', () => {
    expect(init().status).toBe(0);
    const r = runCli(['--workflow', FAKE, 'test', 'login works']);
    expect(r.status).toBe(1);
    expect(r.out).toContain(FAKE);
  });
});

describe('option-name collisions are deliberate', () => {
  it('only the known subcommand options share a name with a root option', () => {
    const program = buildProgram();
    const root = new Set(program.options.map((o) => o.attributeName()));
    const collisions: string[] = [];
    const walk = (cmd: typeof program, prefix: string): void => {
      for (const sub of cmd.commands) {
        const name = `${prefix}${sub.name()}`;
        for (const o of sub.options) {
          if (root.has(o.attributeName())) collisions.push(`${name} ${o.long}`);
        }
        walk(sub, `${name} `);
      }
    };
    walk(program, '');
    // Each of these is read with optsWithGlobals() so either position works.
    expect(collisions.sort()).toEqual(
      [
        'evidence export --workflow',
        'history --workflow',
        'init --mode',
        'init --non-interactive',
        'review --workflow',
        'run --workflow',
        'snapshot review --workflow',
        'test --workflow',
      ].sort(),
    );
  });
});
