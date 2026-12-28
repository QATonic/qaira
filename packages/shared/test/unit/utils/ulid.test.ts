import { describe, expect, it } from 'vitest';
import { ulid } from '../../../src/utils/ulid.js';

describe('ulid()', () => {
  it('returns a 26-character Crockford-base32 string', () => {
    const id = ulid();
    expect(id).toHaveLength(26);
    expect(id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  });

  it('produces monotonically sortable ids when generated in sequence', () => {
    const a = ulid();
    const b = ulid();
    const c = ulid();
    const sorted = [a, b, c].slice().sort();
    expect(sorted).toEqual([a, b, c]);
  });

  it('produces unique ids across many calls', () => {
    const ids = new Set<string>();
    for (let i = 0; i < 1000; i++) ids.add(ulid());
    expect(ids.size).toBe(1000);
  });
});
