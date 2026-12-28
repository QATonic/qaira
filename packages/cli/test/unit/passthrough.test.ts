import { describe, expect, it } from 'vitest';
import { splitPlaywrightArgs } from '../../src/passthrough.js';

const argv = (...a: string[]): string[] => ['node', 'qaira', 'run', ...a];

describe('splitPlaywrightArgs (live test H7: `run -- -g` lost its arguments)', () => {
  it('sends everything after -- to Playwright, not to [pattern]', () => {
    expect(splitPlaywrightArgs(argv('--xray', '--', '-g', 'login'), '-g')).toEqual({
      ok: true,
      pattern: undefined,
      playwrightArgs: ['-g', 'login'],
    });
  });

  it('keeps a pattern given before --', () => {
    expect(splitPlaywrightArgs(argv('auth', '--', '-g', 'login'), 'auth')).toEqual({
      ok: true,
      pattern: 'auth',
      playwrightArgs: ['-g', 'login'],
    });
  });

  it('is a no-op without --', () => {
    expect(splitPlaywrightArgs(argv('auth'), 'auth')).toEqual({
      ok: true,
      pattern: 'auth',
      playwrightArgs: [],
    });
  });

  it('refuses flags that would replace Qaira’s reporter or config', () => {
    for (const flag of ['--reporter=line', '--config', '-c']) {
      const r = splitPlaywrightArgs(argv('--', flag), flag);
      expect(r.ok).toBe(false);
    }
  });
});
