import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../../../src/audit/hash.js';

describe('sha256Hex', () => {
  it('matches the canonical SHA-256 of "abc" (FIPS 180-4 test vector)', () => {
    expect(sha256Hex('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });

  it('returns 64-character lowercase hex', () => {
    const out = sha256Hex('any input');
    expect(out).toHaveLength(64);
    expect(out).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is deterministic for the same input', () => {
    const a = sha256Hex('qaira');
    const b = sha256Hex('qaira');
    expect(a).toBe(b);
  });

  it('produces different output for differing inputs', () => {
    expect(sha256Hex('a')).not.toBe(sha256Hex('b'));
  });

  it('handles the empty string (FIPS test vector)', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });
});
