import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { runAxe, AxeRunError } from '../../../src/a11y/run-axe.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const stubScript = path.resolve(__dirname, '../../fixtures/a11y/stub-axe.mjs');

const ENV_KEYS = [
  'QAIRA_STUB_AXE_EXIT',
  'QAIRA_STUB_AXE_OMIT_OUTPUT',
  'QAIRA_STUB_AXE_BAD_JSON',
  'QAIRA_STUB_AXE_EMPTY',
  'QAIRA_STUB_AXE_LEGACY_SHAPE',
  'QAIRA_STUB_AXE_WITH_BUCKETS',
];

afterEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
});

describe('runAxe', () => {
  it('parses the findings array from a successful scan, tagged kind=violation', async () => {
    const findings = await runAxe({
      url: 'http://x/',
      cwd: process.cwd(),
      command: ['node', stubScript],
    });
    expect(findings).toHaveLength(2);
    expect(findings[0]?.id).toBe('color-contrast');
    expect(findings[0]?.impact).toBe('serious');
    expect(findings[0]?.kind).toBe('violation');
    expect(findings[1]?.id).toBe('image-alt');
    expect(findings[1]?.nodes[0]?.target).toEqual(['img']);
  });

  it('preserves incomplete + best_practice buckets', async () => {
    process.env.QAIRA_STUB_AXE_WITH_BUCKETS = '1';
    const findings = await runAxe({
      url: 'http://x/',
      cwd: process.cwd(),
      command: ['node', stubScript],
    });
    expect(findings.map((f) => f.kind)).toEqual([
      'violation',
      'violation',
      'incomplete',
      'best_practice',
    ]);
  });

  it('back-compat: defaults a bare { violations } array to kind=violation', async () => {
    process.env.QAIRA_STUB_AXE_LEGACY_SHAPE = '1';
    const findings = await runAxe({
      url: 'http://x/',
      cwd: process.cwd(),
      command: ['node', stubScript],
    });
    expect(findings).toHaveLength(2);
    expect(findings.every((f) => f.kind === 'violation')).toBe(true);
  });

  it('returns an empty array for a clean scan', async () => {
    process.env.QAIRA_STUB_AXE_EMPTY = '1';
    const findings = await runAxe({
      url: 'http://x/',
      cwd: process.cwd(),
      command: ['node', stubScript],
    });
    expect(findings).toEqual([]);
  });

  it('throws deps_missing (code) when the runner exits 3', async () => {
    process.env.QAIRA_STUB_AXE_EXIT = '3';
    await expect(
      runAxe({ url: 'http://x/', cwd: process.cwd(), command: ['node', stubScript] }),
    ).rejects.toMatchObject({ code: 'qaira.axe.deps_missing' });
  });

  it('throws subprocess_error on a non-3 nonzero exit', async () => {
    process.env.QAIRA_STUB_AXE_EXIT = '4';
    await expect(
      runAxe({ url: 'http://x/', cwd: process.cwd(), command: ['node', stubScript] }),
    ).rejects.toMatchObject({ code: 'qaira.axe.subprocess_error' });
  });

  it('throws no_output when the runner exits 0 without writing', async () => {
    process.env.QAIRA_STUB_AXE_OMIT_OUTPUT = '1';
    await expect(
      runAxe({ url: 'http://x/', cwd: process.cwd(), command: ['node', stubScript] }),
    ).rejects.toMatchObject({ code: 'qaira.axe.no_output' });
  });

  it('throws invalid_json when the runner writes garbage', async () => {
    process.env.QAIRA_STUB_AXE_BAD_JSON = '1';
    await expect(
      runAxe({ url: 'http://x/', cwd: process.cwd(), command: ['node', stubScript] }),
    ).rejects.toBeInstanceOf(AxeRunError);
  });
});
