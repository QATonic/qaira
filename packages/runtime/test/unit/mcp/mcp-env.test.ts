import { describe, expect, it } from 'vitest';
import {
  buildSubprocessEnv,
  isEnvReference,
  looksLikeSecret,
  resolveEnvReferences,
} from '../../../src/mcp/mcp-env.js';

describe('isEnvReference', () => {
  it('recognises $VAR and ${VAR} forms', () => {
    expect(isEnvReference('$TOKEN')).toBe(true);
    expect(isEnvReference('${GITHUB_TOKEN}')).toBe(true);
    expect(isEnvReference('  $X  ')).toBe(true); // trimmed
  });
  it('rejects literals and malformed refs', () => {
    expect(isEnvReference('ghp_abcdef')).toBe(false);
    expect(isEnvReference('$1BAD')).toBe(false); // starts with digit
    expect(isEnvReference('prefix-$VAR')).toBe(false);
    expect(isEnvReference('')).toBe(false);
  });
});

describe('looksLikeSecret', () => {
  it('flags well-known token shapes', () => {
    expect(looksLikeSecret('ghp_0123456789abcdef0123456789abcdef0123')).toBe(true);
    expect(looksLikeSecret('sk-ant-api03-abcDEF123')).toBe(true);
    expect(looksLikeSecret('glpat-xxxxxxxxxxxxxxxxxxxx')).toBe(true);
    expect(looksLikeSecret('xoxb-123-456-abcDEF')).toBe(true);
    expect(looksLikeSecret('AKIAIOSFODNN7EXAMPLE')).toBe(true);
  });
  it('flags long high-entropy mixed strings', () => {
    expect(looksLikeSecret('a1b2c3d4e5f6g7h8i9j0k1l2m3')).toBe(true);
  });
  it('does NOT flag references, short values, or plain words', () => {
    expect(looksLikeSecret('$GITHUB_TOKEN')).toBe(false);
    expect(looksLikeSecret('${TOKEN}')).toBe(false);
    expect(looksLikeSecret('placeholder')).toBe(false);
    expect(looksLikeSecret('true')).toBe(false);
    expect(looksLikeSecret('/usr/local/bin')).toBe(false);
    expect(looksLikeSecret('')).toBe(false);
  });
});

describe('resolveEnvReferences', () => {
  it('resolves references from the provided parent env', () => {
    const { resolved, missing } = resolveEnvReferences({ TOKEN: '$MY_TOKEN', MODE: 'fast' }, {
      MY_TOKEN: 'secret-value',
    } as NodeJS.ProcessEnv);
    expect(resolved).toEqual({ TOKEN: 'secret-value', MODE: 'fast' });
    expect(missing).toEqual([]);
  });

  it('reports (and drops) references whose target is unset', () => {
    const { resolved, missing } = resolveEnvReferences(
      { TOKEN: '$ABSENT' },
      {} as NodeJS.ProcessEnv,
    );
    expect(resolved).toEqual({});
    expect(missing).toEqual(['TOKEN']);
  });

  it('passes literal values through unchanged', () => {
    const { resolved } = resolveEnvReferences({ A: 'literal' }, {} as NodeJS.ProcessEnv);
    expect(resolved['A']).toBe('literal');
  });
});

describe('buildSubprocessEnv', () => {
  it('includes only a safe base from the parent env, NOT secrets', () => {
    const parent = {
      PATH: '/usr/bin',
      HOME: '/home/u',
      ANTHROPIC_API_KEY: 'sk-ant-leak',
      AWS_SECRET_ACCESS_KEY: 'aws-leak',
      RANDOM_SECRET: 'nope',
    } as NodeJS.ProcessEnv;
    const env = buildSubprocessEnv({ GITHUB_TOKEN: 'resolved' }, parent);
    // Safe base is inherited…
    expect(env['PATH']).toBe('/usr/bin');
    expect(env['HOME']).toBe('/home/u');
    // …the server's own env is present…
    expect(env['GITHUB_TOKEN']).toBe('resolved');
    // …but parent secrets are NOT leaked through.
    expect(env['ANTHROPIC_API_KEY']).toBeUndefined();
    expect(env['AWS_SECRET_ACCESS_KEY']).toBeUndefined();
    expect(env['RANDOM_SECRET']).toBeUndefined();
  });

  it('lets the server env override a base key', () => {
    const env = buildSubprocessEnv({ PATH: '/custom' }, { PATH: '/usr/bin' } as NodeJS.ProcessEnv);
    expect(env['PATH']).toBe('/custom');
  });
});
