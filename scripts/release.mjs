#!/usr/bin/env node
/**
 * Qaira release driver (W10-T5).
 *
 * Usage:
 *   pnpm release              # dry-run (default — never publishes)
 *   pnpm release -- --execute # actually bump + tag + (CI publishes)
 *   pnpm release -- --type=minor --execute
 *
 * What it does:
 *   1. Validate working tree is clean.
 *   2. Run typecheck + lint + full test suite + build.
 *   3. Compute the next version (semver bump).
 *   4. Update packages/cli/package.json + root package.json.
 *   5. Generate a CHANGELOG.md entry from `git log` since the last tag.
 *   6. Create a `vX.Y.Z` git tag + commit.
 *
 * What it does NOT do:
 *   - npm publish — that's the job of the GitHub Actions workflow on
 *     tag push (.github/workflows/release.yml), which runs the full CI
 *     workflow on the tag first. Local invocation
 *     never has the npm token.
 *   - git push — explicit step; reviewer pushes the tag manually.
 *
 * Why dry-run by default: this script bumps version + tags. You
 * generally only want to do that on purpose.
 */

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pnpmInvocation } from './lib/pnpm-invocation.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const cliPkgPath = path.join(repoRoot, 'packages', 'cli', 'package.json');
const rootPkgPath = path.join(repoRoot, 'package.json');
const changelogPath = path.join(repoRoot, 'CHANGELOG.md');

const args = process.argv.slice(2);
const flag = (name) => args.find((a) => a === name || a.startsWith(`${name}=`));
const flagValue = (name, fallback) => {
  const a = flag(name);
  if (a === undefined) return fallback;
  if (a === name) return true;
  return a.split('=')[1];
};

const execute = flagValue('--execute', false) === true;
const bumpType = flagValue('--type', 'patch'); // patch | minor | major | prerelease
const dry = !execute;

function log(s) {
  process.stdout.write(`${s}\n`);
}
function fail(msg) {
  process.stderr.write(`✗ ${msg}\n`);
  process.exit(1);
}
function step(s) {
  log(`\n→ ${s}`);
}

function sh(cmd, args, opts = {}) {
  const invocation = cmd === 'pnpm' ? pnpmInvocation(args) : { command: cmd, args };
  const r = spawnSync(invocation.command, invocation.args, {
    cwd: repoRoot,
    stdio: opts.captureStdout ? ['ignore', 'pipe', 'inherit'] : 'inherit',
    encoding: 'utf-8',
  });
  if (r.status !== 0) fail(`${cmd} ${args.join(' ')} → exit ${r.status}`);
  return r.stdout?.trim();
}

function ensureCleanTree() {
  step('Validate working tree is clean');
  const out = sh('git', ['status', '--porcelain'], { captureStdout: true });
  // Filter out harness-generated noise that's intentionally never
  // committed (Claude Code's per-session permission cache).
  const dirty = (out ?? '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .filter((l) => !l.endsWith('.claude/settings.local.json'));
  if (dirty.length > 0) {
    fail(`working tree has uncommitted changes:\n${dirty.join('\n')}\nStash or commit first.`);
  }
  log('  ✓ clean');
}

function runCi() {
  step('Run typecheck');
  sh('pnpm', ['typecheck']);
  step('Run lint');
  sh('pnpm', ['lint']);
  step('Run tests');
  sh('pnpm', ['test']);
  step('Build');
  sh('pnpm', ['build']);
}

function bumpSemver(version, type) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([\w.]+))?$/.exec(version);
  if (!m) fail(`unparseable version: ${version}`);
  let [, major, minor, patch, pre] = m;
  major = Number(major);
  minor = Number(minor);
  patch = Number(patch);
  switch (type) {
    case 'major':
      return `${major + 1}.0.0`;
    case 'minor':
      return `${major}.${minor + 1}.0`;
    case 'patch':
      return `${major}.${minor}.${patch + 1}`;
    case 'prerelease': {
      // 0.1.0-alpha.0 → 0.1.0-alpha.1; 0.1.0 → 0.1.1-alpha.0
      if (!pre) return `${major}.${minor}.${patch + 1}-alpha.0`;
      const pm = /^(.+?)\.(\d+)$/.exec(pre);
      if (!pm) return `${major}.${minor}.${patch}-${pre}.1`;
      return `${major}.${minor}.${patch}-${pm[1]}.${Number(pm[2]) + 1}`;
    }
    default:
      fail(`unknown bump type: ${type} (expected: patch|minor|major|prerelease)`);
  }
}

function readJson(p) {
  return JSON.parse(readFileSync(p, 'utf-8'));
}
function writeJson(p, obj) {
  writeFileSync(p, JSON.stringify(obj, null, 2) + '\n');
}

function lastTag() {
  const r = spawnSync('git', ['describe', '--tags', '--abbrev=0'], {
    cwd: repoRoot,
    encoding: 'utf-8',
  });
  return r.status === 0 ? r.stdout.trim() : '';
}

function generateChangelogEntry(version) {
  const since = lastTag();
  const range = since ? `${since}..HEAD` : 'HEAD';
  // Read the bare subject lines and prepend `- ` in JS.
  const r = spawnSync('git', ['log', '--pretty=format:%s', range], {
    cwd: repoRoot,
    encoding: 'utf-8',
  });
  const lines = (r.stdout ?? '')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((s) => `- ${s}`);
  const date = new Date().toISOString().slice(0, 10);
  const heading = `## [${version}] — ${date}`;
  const body = lines.length === 0 ? '_(no commits)_' : lines.join('\n');
  return `${heading}\n\n${body}\n`;
}

/** The body of a non-empty `## [Unreleased]` section, or null. */
function unreleasedSection() {
  if (!existsSync(changelogPath)) return null;
  const text = readFileSync(changelogPath, 'utf-8');
  const match = /^## \[Unreleased\][^\n]*\n([\s\S]*?)(?=^## \[|(?![\s\S]))/m.exec(text);
  const body = match?.[1]?.trim() ?? '';
  return body.length > 0 ? `${body}\n` : null;
}

/** Rename `## [Unreleased]` to the released version, keeping its curated notes. */
function promoteUnreleased(version, date) {
  const text = readFileSync(changelogPath, 'utf-8');
  writeFileSync(
    changelogPath,
    text.replace(/^## \[Unreleased\][^\n]*$/m, `## [${version}] — ${date}`),
  );
}

function prependChangelog(entry) {
  const existing = existsSync(changelogPath) ? readFileSync(changelogPath, 'utf-8') : '';
  // The header is everything up to (and not including) the first
  // `## [` heading. Preserve it.
  const headerMatch = /^([\s\S]*?)(?=^## \[)/m.exec(existing);
  const header = headerMatch ? headerMatch[1] : existing;
  const rest = headerMatch ? existing.slice(header.length) : '';
  const next = `${header}${entry}\n${rest}`.replace(/\n{3,}/g, '\n\n');
  writeFileSync(changelogPath, next);
}

async function main() {
  log(`Qaira release · ${dry ? 'DRY-RUN (use --execute to actually bump + tag)' : 'EXECUTE'}`);

  ensureCleanTree();
  runCi();

  const cliPkg = readJson(cliPkgPath);
  const rootPkg = readJson(rootPkgPath);
  const current = cliPkg.version;
  const next = bumpSemver(current, bumpType);
  log(`\nCurrent version: ${current}`);
  log(`Next version:    ${next} (${bumpType})`);

  // READMEs must not name any version but the one being released (defect 9e).
  step('README version check');
  sh('node', [path.join(repoRoot, 'scripts', 'check-readme-version.mjs'), `--version=${next}`]);

  // A curated `## [Unreleased]` section becomes the release's entry; only
  // without one is an entry generated from the commit subjects.
  const curated = unreleasedSection();
  const date = new Date().toISOString().slice(0, 10);
  const entry =
    curated !== null ? `## [${next}] — ${date}\n\n${curated}` : generateChangelogEntry(next);
  log(`\nChangelog entry${curated !== null ? ' (the curated Unreleased section)' : ''}:\n`);
  log(curated !== null ? `## [${next}] — ${date}\n(${curated.split('\n').length} lines)` : entry);

  if (dry) {
    log('\n— dry-run — skipping bump, changelog write, commit, tag.');
    log(
      'Re-run with `pnpm release -- --execute --type=patch|minor|major|prerelease` to actually release.',
    );
    return;
  }

  step(`Bump version → ${next}`);
  cliPkg.version = next;
  writeJson(cliPkgPath, cliPkg);
  if (rootPkg.version !== undefined && rootPkg.version !== '0.0.0') {
    rootPkg.version = next;
    writeJson(rootPkgPath, rootPkg);
  }

  step('Write CHANGELOG.md entry');
  if (curated !== null) promoteUnreleased(next, date);
  else prependChangelog(entry);

  step('Commit + tag');
  sh('git', ['add', cliPkgPath, rootPkgPath, changelogPath]);
  sh('git', ['commit', '-m', `release: v${next}`]);
  sh('git', ['tag', '-a', `v${next}`, '-m', `Release v${next}`]);

  log(`\n✓ Released v${next} locally.`);
  log('Next: git push origin main && git push origin v' + next);
  log('GitHub Actions will run the release workflow on tag push.');
}

main().catch((err) => fail(err instanceof Error ? (err.stack ?? err.message) : String(err)));
