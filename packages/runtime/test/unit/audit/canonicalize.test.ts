import { describe, expect, it } from 'vitest';
import { canonicalize } from '../../../src/audit/canonicalize.js';

describe('canonicalize', () => {
  it('produces identical output regardless of object key insertion order', () => {
    const a = { z: 1, a: 2, m: 3 };
    const b = { a: 2, m: 3, z: 1 };
    expect(canonicalize(a)).toBe(canonicalize(b));
  });

  it('sorts keys recursively in nested objects', () => {
    const a = { outer: { z: 1, a: 2 }, top: 'x' };
    const b = { top: 'x', outer: { a: 2, z: 1 } };
    expect(canonicalize(a)).toBe(canonicalize(b));
    expect(canonicalize(a)).toBe('{"outer":{"a":2,"z":1},"top":"x"}');
  });

  it('preserves array order (arrays are ordered, not sets)', () => {
    expect(canonicalize([3, 1, 2])).toBe('[3,1,2]');
    expect(canonicalize([3, 1, 2])).not.toBe(canonicalize([1, 2, 3]));
  });

  it('handles primitives unchanged', () => {
    expect(canonicalize('hello')).toBe('"hello"');
    expect(canonicalize(42)).toBe('42');
    expect(canonicalize(true)).toBe('true');
    expect(canonicalize(null)).toBe('null');
  });

  it('handles arrays of objects with consistent inner sorting', () => {
    const a = [
      { z: 1, a: 2 },
      { y: 3, b: 4 },
    ];
    expect(canonicalize(a)).toBe('[{"a":2,"z":1},{"b":4,"y":3}]');
  });

  it('emits no whitespace', () => {
    const result = canonicalize({ a: 1, b: [2, 3] });
    expect(result).not.toMatch(/\s/);
  });

  it('produces deterministic output across repeated invocations', () => {
    const obj = { x: { y: { z: [1, 2, { a: 'b' }] } }, top: 'value' };
    const first = canonicalize(obj);
    for (let i = 0; i < 100; i++) {
      expect(canonicalize(obj)).toBe(first);
    }
  });

  it('drops undefined values inside objects (matches JSON.stringify)', () => {
    expect(canonicalize({ a: 1, b: undefined })).toBe('{"a":1}');
  });
});
