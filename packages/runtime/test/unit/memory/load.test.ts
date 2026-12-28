import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PROJECT_MEMORY_FILENAME, loadProjectMemory } from '../../../src/memory/load.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-memory-'));
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('loadProjectMemory', () => {
  it('returns null when QAIRA.md is missing (project not yet initialised)', () => {
    expect(loadProjectMemory(tmpDir)).toBeNull();
  });

  it('reads, parses, and exposes sections from a real-shaped QAIRA.md', () => {
    const md = `# Qaira Project Memory

> auto-generated

## Project Overview
Sample app description.

## Test Conventions
- Locator preference: data-testid > role > text

## Risk Hotspots
- Auth flow
- Payments

## Domain Oracles
- A successful login redirects to /dashboard
`;
    writeFileSync(path.join(tmpDir, PROJECT_MEMORY_FILENAME), md, 'utf-8');

    const m = loadProjectMemory(tmpDir);
    expect(m).not.toBeNull();
    expect(m!.sections.get('Project Overview')).toContain('Sample app');
    expect(m!.sections.get('Test Conventions')).toContain('data-testid');
    expect(m!.sections.get('Risk Hotspots')).toContain('Auth flow');
    expect(m!.sections.get('Domain Oracles')).toContain('/dashboard');
    // Raw is preserved verbatim.
    expect(m!.raw).toBe(md);
  });

  it('tolerates a malformed-but-readable file (no headings)', () => {
    writeFileSync(
      path.join(tmpDir, PROJECT_MEMORY_FILENAME),
      'just some text without any markdown headings',
      'utf-8',
    );
    const m = loadProjectMemory(tmpDir);
    expect(m).not.toBeNull();
    expect(m!.sections.size).toBe(0);
    expect(m!.raw).toContain('without any markdown headings');
  });
});
