import pino, { type Logger } from 'pino';

export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';

export interface CreateLoggerOptions {
  level?: LogLevel;
  /** Disable pino-pretty (e.g., for tests or when piping to a file). */
  raw?: boolean;
}

/**
 * Create a pino logger that writes to stderr per CLAUDE.md logging conventions.
 * stdout is reserved for command output (NDJSON in --json mode).
 *
 * Default level is `info`; `--verbose` raises to `debug`, `--debug` to `trace`.
 */
export function createLogger(opts: CreateLoggerOptions = {}): Logger {
  const level = opts.level ?? 'info';
  if (opts.raw) {
    return pino({ level }, pino.destination(2)); // fd 2 = stderr
  }
  return pino({
    level,
    transport: {
      target: 'pino-pretty',
      options: {
        destination: 2,
        colorize: true,
        translateTime: 'SYS:HH:MM:ss.l',
        ignore: 'pid,hostname',
      },
    },
  });
}

/**
 * Resolve the effective log level from global flags. `--debug` wins over
 * `--verbose`; `--quiet` suppresses anything below warn.
 */
export function resolveLogLevel(flags: {
  debug?: boolean;
  verbose?: boolean;
  quiet?: boolean;
}): LogLevel {
  if (flags.debug) return 'trace';
  if (flags.verbose) return 'debug';
  if (flags.quiet) return 'warn';
  return 'info';
}
