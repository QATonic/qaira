import { describe, expect, it } from 'vitest';
import { createLogger, resolveLogLevel } from '../../src/logger.js';

describe('resolveLogLevel', () => {
  it('uses the documented precedence and default', () => {
    expect(resolveLogLevel({})).toBe('info');
    expect(resolveLogLevel({ quiet: true })).toBe('warn');
    expect(resolveLogLevel({ quiet: true, verbose: true })).toBe('debug');
    expect(resolveLogLevel({ quiet: true, verbose: true, debug: true })).toBe('trace');
  });
});

describe('createLogger', () => {
  it('creates a raw stderr logger at the requested level', () => {
    const logger = createLogger({ raw: true, level: 'debug' });
    expect(logger.level).toBe('debug');
    logger.flush();
  });

  it('creates the pretty logger with the default info level', () => {
    const logger = createLogger();
    expect(logger.level).toBe('info');
    logger.flush();
  });
});
