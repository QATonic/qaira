/**
 * Live test H7: an xray run of API tests captured 0 requests and said nothing.
 */
import { describe, expect, it } from 'vitest';
import { xrayNoTrafficWarning } from '../../../src/execution/playwright-adapter.js';

describe('xrayNoTrafficWarning', () => {
  it('explains an empty capture when tests ran', () => {
    expect(xrayNoTrafficWarning(0, 3)).toMatch(/browser traffic only.*`request` fixture/);
  });
  it('is silent when traffic was captured or nothing ran', () => {
    expect(xrayNoTrafficWarning(12, 3)).toBeNull();
    expect(xrayNoTrafficWarning(0, 0)).toBeNull();
  });
});
