#!/usr/bin/env node
/**
 * One-shot find-and-replace for the GitHub org/repo name across the
 * codebase. Used during the v0.1.0-alpha → public-launch transition
 * to flip the placeholder `qatonic/qaira` to the real coordinates.
 *
 * Usage:
 *   node scripts/set-org-name.mjs <org>/<repo>
 *
 * Idempotent: re-running with the same target is a no-op.
 */
import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const target = process.argv[2];
if (!target || !/^[\w.-]+\/[\w.-]+$/.test(target)) {
  process.stderr.write('usage: set-org-name <org>/<repo>\n');
  process.exit(1);
}

// Source-of-truth placeholder. Anything matching this string in the
// tracked tree gets rewritten.
const placeholder = 'qatonic/qaira';

let files;
try {
  files = execSync(`git grep -l --untracked "${placeholder}" || true`, {
    encoding: 'utf8',
    cwd: process.cwd(),
  })
    .trim()
    .split('\n')
    .filter(Boolean);
} catch (err) {
  process.stderr.write(`git grep failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(2);
}

if (files.length === 0) {
  process.stdout.write(`(no occurrences of ${placeholder} found — nothing to do)\n`);
  process.exit(0);
}

let edited = 0;
for (const f of files) {
  const before = readFileSync(f, 'utf8');
  const after = before.replaceAll(placeholder, target);
  if (before !== after) {
    writeFileSync(f, after);
    edited++;
    process.stdout.write(`✓ ${f}\n`);
  }
}

process.stdout.write(
  `\n${edited} file${edited === 1 ? '' : 's'} updated: ${placeholder} → ${target}\n`,
);
process.stdout.write('Next: review the diff, run `pnpm e2e`, then commit.\n');
