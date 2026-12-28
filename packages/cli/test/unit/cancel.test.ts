import { describe, expect, it, vi } from 'vitest';
import { cancelOnSigint } from '../../src/cancel.js';
import { ExitCode } from '../../src/exit-codes.js';

// OpenAI live run (O17): Ctrl+C killed the process mid-step and left the
// workflow "running" under a five-minute lease.
describe('cancelOnSigint', () => {
  it('aborts on the first Ctrl+C and exits 130 on the second', () => {
    const notices: string[] = [];
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    const cancel = cancelOnSigint((t) => notices.push(t));
    try {
      process.emit('SIGINT');
      expect(cancel.signal.aborted).toBe(true);
      expect(exit).not.toHaveBeenCalled();
      expect(notices.join('')).toMatch(/Cancelling/);
      process.emit('SIGINT');
      expect(exit).toHaveBeenCalledWith(ExitCode.CANCELLED);
    } finally {
      cancel.dispose();
      exit.mockRestore();
    }
  });

  it('removes its handler on dispose', () => {
    const before = process.listenerCount('SIGINT');
    const cancel = cancelOnSigint(() => {});
    expect(process.listenerCount('SIGINT')).toBe(before + 1);
    cancel.dispose();
    expect(process.listenerCount('SIGINT')).toBe(before);
  });
});
