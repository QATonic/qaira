/**
 * Live test: `qaira history --limit abc` crashed with exit 5. Numeric options
 * now reject bad values as usage errors before any command runs.
 */
import { describe, expect, it } from 'vitest';
import { applyMachineMode, buildProgram } from '../../src/index.js';

async function parseError(argv: string[]): Promise<{ code?: string; message?: string }> {
  const program = buildProgram()
    .configureOutput({ writeOut: () => {}, writeErr: () => {} })
    .exitOverride();
  for (const sub of program.commands) {
    sub.exitOverride();
    for (const subsub of sub.commands) subsub.exitOverride();
  }
  return program.parseAsync(['node', 'qaira', ...argv]).then(
    () => ({}),
    (e: { code?: string; message?: string }) => e,
  );
}

describe('numeric options', () => {
  it.each([
    [['history', '--limit', 'abc']],
    [['history', '--limit', '0']],
    [['run', '--retry', '-1']],
    [['run', '--workers', '1.5']],
    [['explore', 'http://x', '--duration', 'soon']],
    [['snapshot', 'review', '--auto-apply-threshold', '2']],
  ])('%j is a usage error', async (argv) => {
    const err = await parseError(argv);
    expect(err.code).toBe('commander.invalidArgument');
    expect(err.message).toMatch(/is not a/);
  });
});

describe('history --status', () => {
  it('rejects an unknown status instead of ignoring it', async () => {
    const err = await parseError(['history', '--status', 'bogus']);
    expect(err.code).toBe('commander.invalidArgument');
  });
  it('accepts display and stored names', async () => {
    for (const s of ['completed', 'aborted', 'succeeded']) {
      const program = buildProgram();
      const history = program.commands.find((c) => c.name() === 'history')!;
      history.action(() => {});
      await program.parseAsync(['node', 'qaira', 'history', '--status', s]);
      expect(history.opts()['status']).toBe(s);
    }
  });
});

describe('applyMachineMode (live test: no JSON envelope for parse errors)', () => {
  it.each([
    [['doctor', '--bogus'], 'commander.unknownOption'],
    [['config', 'set', 'mode'], 'commander.missingArgument'],
    [['evidence', 'pack'], 'commander.missingMandatoryOptionValue'],
  ])('%j rejects with a CommanderError instead of printing and exiting', async (argv, code) => {
    const program = buildProgram();
    applyMachineMode(program);
    const err = await program.parseAsync(['node', 'qaira', '--json', ...argv]).then(
      () => null,
      (e: { code?: string }) => e,
    );
    expect(err?.code).toBe(code);
  });
});
