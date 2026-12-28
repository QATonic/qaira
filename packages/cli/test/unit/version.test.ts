import { describe, expect, it } from 'vitest';
import packageJson from '../../package.json';
import { getQairaVersion } from '../../src/version.js';

describe('getQairaVersion', () => {
  it('uses the CLI package metadata as the product version source', () => {
    expect(getQairaVersion()).toBe(packageJson.version);
  });
});
