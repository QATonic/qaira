import { spawnSync } from 'node:child_process';

/**
 * Recent-repository context handed to the `visual.diff` classifier so it
 * can disambiguate an intentional change (the diff region matches a recent
 * commit / changed file) from a regression.
 */
export interface RecentChanges {
  commitMessages: string[];
  changedFiles: string[];
}

/**
 * Collect the last `n` commit subjects + the files they touched, by
 * shelling out to git in `cwd`. Best-effort: if git is absent, the
 * directory isn't a repo, or anything fails, returns empty arrays rather
 * than throwing — the classifier degrades to diffStats-only (it just
 * loses a signal, it doesn't break).
 *
 * We intentionally read history, never write — no `git add`/`commit`/etc.
 */
export function collectRecentChanges(cwd: string, n = 10): RecentChanges {
  const commitMessages = runGit(cwd, ['log', `-n${n}`, '--pretty=format:%s']);
  // Files changed across the last n commits (deduped, capped).
  const changedFilesRaw = runGit(cwd, ['log', `-n${n}`, '--name-only', '--pretty=format:']);
  const changedFiles = [...new Set(changedFilesRaw.filter((l) => l.trim().length > 0))].slice(
    0,
    50,
  );
  return { commitMessages, changedFiles };
}

/** Run a read-only git command; return stdout lines, or [] on any failure. */
function runGit(cwd: string, args: readonly string[]): string[] {
  try {
    const res = spawnSync('git', [...args], {
      cwd,
      encoding: 'utf-8',
      // Don't let a slow/hung git block a check forever.
      timeout: 5_000,
      shell: false,
    });
    if (res.status !== 0 || typeof res.stdout !== 'string') return [];
    return res.stdout
      .split('\n')
      .map((l) => l.replace(/\r$/, ''))
      .filter((l) => l.length > 0);
  } catch {
    return [];
  }
}
