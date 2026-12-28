import { ExitCode } from './exit-codes.js';

export type SigintCancel = {
  /** Aborted on the first Ctrl+C; pass it as the command's `cancelSignal`. */
  signal: AbortSignal;
  /** Remove the handler once the command has finished. */
  dispose: () => void;
};

/**
 * Turn Ctrl+C into a clean cancellation. Without a handler Node killed the
 * process mid-step: the workflow stayed "running" and kept its lease for five
 * minutes (OpenAI live run). The first Ctrl+C aborts the signal, which stops
 * the model call or Playwright run in flight and ends the workflow as
 * `cancelled`; a second one exits immediately with 130.
 *
 * @param write Where the notice goes (stderr by default).
 */
export function cancelOnSigint(
  write: (text: string) => void = (text) => {
    process.stderr.write(text);
  },
): SigintCancel {
  const controller = new AbortController();
  const onSigint = (): void => {
    if (!controller.signal.aborted) {
      controller.abort();
      write('\nCancelling — stopping the current step. Press Ctrl+C again to quit now.\n');
      return;
    }
    process.exit(ExitCode.CANCELLED);
  };
  process.on('SIGINT', onSigint);
  return { signal: controller.signal, dispose: () => process.off('SIGINT', onSigint) };
}
