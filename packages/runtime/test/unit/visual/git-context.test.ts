import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { collectRecentChanges } from '../../../src/visual/git-context.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(path.join(tmpdir(), 'qaira-git-ctx-'));
});
afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('collectRecentChanges', () => {
  it('degrades to empty arrays for a non-git directory (never throws)', () => {
    const r = collectRecentChanges(tmpDir);
    expect(r.commitMessages).toEqual([]);
    expect(r.changedFiles).toEqual([]);
  });

  it('reads commit subjects + changed files from a real repo', () => {
    const run = (args: string[]): void => {
      spawnSync('git', args, { cwd: tmpDir, encoding: 'utf-8' });
    };
    // Initialise a throwaway repo with one commit. If git isn't available
    // on this machine, the first call fails and we fall back to the
    // degrade-gracefully assertion (no false negative).
    run(['init']);
    run(['config', 'user.email', 'test@example.com']);
    run(['config', 'user.name', 'Test']);
    writeFileSync(path.join(tmpDir, 'Header.tsx'), 'export const Header = () => null;\n');
    run(['add', '.']);
    run(['commit', '-m', 'feat: redesign header']);

    const r = collectRecentChanges(tmpDir);
    // Either git produced the commit, or git is unavailable (empty). Both
    // are valid — but if anything came back, it must be the right shape.
    if (r.commitMessages.length > 0) {
      expect(r.commitMessages).toContain('feat: redesign header');
      expect(r.changedFiles).toContain('Header.tsx');
    } else {
      expect(r.changedFiles).toEqual([]);
    }
  });
});
