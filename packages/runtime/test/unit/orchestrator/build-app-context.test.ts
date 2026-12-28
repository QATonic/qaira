import { describe, expect, it } from 'vitest';
import { buildAppContext } from '../../../src/orchestrator/state-handlers/helpers.js';

describe('buildAppContext', () => {
  it('defaults testIdAttribute to data-testid when absent', () => {
    const ctx = buildAppContext({});
    expect(ctx['testIdAttribute']).toBe('data-testid');
    expect(ctx['locatorPreference']).toEqual(['data-testid', 'role', 'text']);
  });

  it('threads a custom testIdAttribute through to the skill input', () => {
    const ctx = buildAppContext({ testIdAttribute: 'data-test' });
    expect(ctx['testIdAttribute']).toBe('data-test');
  });

  it('ignores a non-string testIdAttribute and falls back to the default', () => {
    const ctx = buildAppContext({ testIdAttribute: 42 });
    expect(ctx['testIdAttribute']).toBe('data-testid');
  });

  it('passes baseUrl through only when it is a string', () => {
    expect(buildAppContext({ baseUrl: 'http://x' })['baseUrl']).toBe('http://x');
    expect('baseUrl' in buildAppContext({})).toBe(false);
  });
});
