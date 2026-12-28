import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildProgram } from '../../src/index.js';

class ExitSignal extends Error {
  constructor(readonly exitCode: number) {
    super(`exit ${exitCode}`);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('machine protocol dispatcher', () => {
  it('silences command rendering and emits one doctor.env JSON envelope', async () => {
    let stdout = '';
    let stderr = '';
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      stdout += String(chunk);
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      stderr += String(chunk);
      return true;
    });
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new ExitSignal(code ?? 0);
    });

    await expect(
      buildProgram().parseAsync(['node', 'qaira', '--json', 'doctor', '--env']),
    ).rejects.toMatchObject({ exitCode: 0 });

    expect(stdoutSpy).toHaveBeenCalledTimes(1);
    // Node may emit its platform-specific experimental SQLite warning while
    // this in-process test dynamically imports Doctor. Reject command and
    // parser rendering here; the built subprocess suite enforces empty stderr.
    expect(stderr).not.toMatch(/(?:^|\n)(?:error:|Usage:|✗ qaira\.)/);
    expect(JSON.parse(stdout)).toMatchObject({
      schemaVersion: '1.1.0',
      kind: 'result',
      command: 'doctor.env',
      status: 'ok',
      exitCode: 0,
      data: { envSnapshot: expect.any(Object) },
    });
  });

  it('exposes mutually exclusive JSON and JSONL modes', async () => {
    const program = buildProgram()
      .configureOutput({ writeOut: () => {}, writeErr: () => {} })
      .exitOverride();
    await expect(
      program.parseAsync(['node', 'qaira', '--json', '--jsonl', 'doctor']),
    ).rejects.toMatchObject({ code: 'commander.conflictingOption' });
    expect(program.helpInformation()).toContain('--jsonl');
  });
});
