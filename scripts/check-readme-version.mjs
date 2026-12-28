#!/usr/bin/env node
// Fails when a README names a version other than the CLI package's (defect 9e).
//
//   node scripts/check-readme-version.mjs              # against packages/cli/package.json
//   node scripts/check-readme-version.mjs --version=X  # against the version being released
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findVersionMismatches } from './lib/readme-version.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const READMES = ['README.md', 'packages/cli/README.md'];

const flag = process.argv.find((a) => a.startsWith('--version='));
const version =
  flag !== undefined
    ? flag.slice('--version='.length)
    : JSON.parse(readFileSync(path.join(root, 'packages/cli/package.json'), 'utf8')).version;

let problems = 0;
for (const rel of READMES) {
  for (const m of findVersionMismatches(readFileSync(path.join(root, rel), 'utf8'), version)) {
    problems += 1;
    process.stderr.write(
      `✗ ${rel}:${m.line} mentions ${m.version} (package is ${version})\n    ${m.text.trim()}\n`,
    );
  }
}
if (problems > 0) {
  process.stderr.write(
    `\n${problems} stale version mention(s). Don't hardcode the current version in READMEs; link to CHANGELOG.md instead.\n`,
  );
  process.exit(1);
}
process.stdout.write(`✓ READMEs mention no version other than ${version}\n`);
