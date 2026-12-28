import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  formatWarning,
  installDeprecationWarningFilter,
  shouldSuppressWarning,
} from '../../src/warnings.js';

afterEach(() => {
  vi.restoreAllMocks();
});

function warning(name: string, message: string, code?: string): Error & { code?: string } {
  const w = new Error(message) as Error & { code?: string };
  w.name = name;
  if (code !== undefined) w.code = code;
  return w;
}

const SQLITE = 'SQLite is an experimental feature and might change at any time';

describe('shouldSuppressWarning', () => {
  it.each(['DEP0190', 'DEP0040'])('suppresses the known transitive warning %s', (code) => {
    expect(shouldSuppressWarning(warning('DeprecationWarning', 'x', code))).toBe(true);
  });

  it('preserves unknown warnings', () => {
    expect(shouldSuppressWarning(warning('DeprecationWarning', 'x', 'DEP9999'))).toBe(false);
    expect(shouldSuppressWarning(warning('Warning', 'x'))).toBe(false);
  });

  // Defect 5: Node 22 flags node:sqlite as experimental; Qaira relies on it.
  it("suppresses Node 22's node:sqlite ExperimentalWarning", () => {
    expect(shouldSuppressWarning(warning('ExperimentalWarning', SQLITE))).toBe(true);
  });

  it('suppresses only that one: other experimental warnings and look-alikes still print', () => {
    expect(
      shouldSuppressWarning(
        warning('ExperimentalWarning', 'VM Modules is an experimental feature'),
      ),
    ).toBe(false);
    expect(shouldSuppressWarning(warning('Warning', SQLITE))).toBe(false);
  });
});

describe('formatWarning', () => {
  it('prints one line, like Node, without a stack trace', () => {
    const w = warning('ExperimentalWarning', 'VM Modules is an experimental feature');
    const text = formatWarning(w, 1234, false);
    expect(text).toBe('(node:1234) ExperimentalWarning: VM Modules is an experimental feature\n');
    expect(text).not.toContain('    at ');
  });

  it('adds the stack only under --trace-warnings', () => {
    const w = warning('Warning', 'something');
    expect(formatWarning(w, 1, true)).toContain('    at ');
  });
});

describe('installDeprecationWarningFilter', () => {
  it('installs the process warning listener only once', () => {
    const removeAllListeners = vi.spyOn(process, 'removeAllListeners').mockReturnValue(process);
    const on = vi.spyOn(process, 'on').mockReturnValue(process);

    installDeprecationWarningFilter();
    installDeprecationWarningFilter();
    installDeprecationWarningFilter();

    expect(removeAllListeners).toHaveBeenCalledOnce();
    expect(removeAllListeners).toHaveBeenCalledWith('warning');
    expect(on).toHaveBeenCalledOnce();
    expect(on).toHaveBeenCalledWith('warning', expect.any(Function));
  });
});
