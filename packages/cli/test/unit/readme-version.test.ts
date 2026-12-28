/**
 * Defect 9e: README prose named stale versions ("v0.5.2 released" while the
 * package was 0.5.3). The release check fails when a README mentions a full
 * version other than the CLI package's.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { findVersionMismatches } from '../../../../scripts/lib/readme-version.mjs';

const read = (rel: string): string => readFileSync(new URL(rel, import.meta.url), 'utf8');
const cliVersion = (JSON.parse(read('../../package.json')) as { version: string }).version;

// The lines that shipped in 0.5.3's READMEs, verbatim.
const STALE = [
  '**Status:** v0.5.2 released; v0.5.3 truth-and-consistency work is active. Qaira remains pre-1.0.',
  '> **Status: pre-1.0 (v0.5.2 released).** Core flows — `init`, `doctor`, test design',
  '**v0.5.2 is released.** v0.5.3 focuses on truth and consistency before the',
].join('\n');

describe('README version check', () => {
  it('fails on the stale 0.5.3 README text', () => {
    const found = findVersionMismatches(STALE, '0.5.3');
    expect(found.map((m) => m.version)).toEqual(['0.5.2', '0.5.2', '0.5.2']);
    expect(found[0]).toMatchObject({ line: 1 });
  });

  it('passes on the current READMEs', () => {
    expect(findVersionMismatches(read('../../../../README.md'), cliVersion)).toEqual([]);
    expect(findVersionMismatches(read('../../README.md'), cliVersion)).toEqual([]);
  });

  it('flags the current version once it is no longer current', () => {
    expect(findVersionMismatches('Now on v0.5.3.', '0.5.3')).toEqual([]);
    expect(findVersionMismatches('Now on v0.5.3.', '0.5.4')).toEqual([
      { line: 1, version: '0.5.3', text: 'Now on v0.5.3.' },
    ]);
  });

  it('ignores roadmap names, IP addresses and dotted dates', () => {
    const text = [
      'Roadmap: v0.6 trustworthy alpha, v0.7 agent runtime. _v0.4: capture_',
      'Serve on http://127.0.0.1:8765/ and 10.0.0.12.',
      'Node 22.13 or newer.',
    ].join('\n');
    expect(findVersionMismatches(text, '0.5.3')).toEqual([]);
  });

  it('compares prerelease versions in full', () => {
    expect(findVersionMismatches('Try 0.6.0-alpha.1 today', '0.6.0-alpha.1')).toEqual([]);
    expect(findVersionMismatches('Try 0.6.0-alpha.1 today', '0.6.0')).toHaveLength(1);
  });
});
