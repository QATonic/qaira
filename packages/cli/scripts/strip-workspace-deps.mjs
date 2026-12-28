#!/usr/bin/env node
/**
 * Remove the internal `@qaira/*` workspace packages from the manifest that
 * npm packs, then restore the original afterwards.
 *
 * Why: the CLI bundles @qaira/{runtime,shared,skills} into dist/index.js
 * (tsup `noExternal`), so they are NOT runtime dependencies for a consumer.
 * But pnpm rewrites `workspace:*` to `0.0.0` at publish time and leaves them
 * in the published `devDependencies`. Those `0.0.0` specifiers 404 on the
 * public registry — they break `npm install` inside the published tarball and
 * look unpolished in `npm view`. They are dev-only, so stripping them from the
 * published manifest is safe and correct.
 *
 *   prepack  → node strip-workspace-deps.mjs        (strip + back up)
 *   postpack → node strip-workspace-deps.mjs --restore
 *
 * Local builds/typecheck still see the deps because they run before prepack.
 */
import { readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgPath = path.join(__dirname, '..', 'package.json');
const backupPath = path.join(__dirname, '..', '.package.json.prepack-backup');

const restore = process.argv.includes('--restore');

if (restore) {
  if (existsSync(backupPath)) {
    writeFileSync(pkgPath, readFileSync(backupPath, 'utf-8'));
    rmSync(backupPath);
    process.stdout.write('[strip-workspace-deps] restored original package.json\n');
  }
  process.exit(0);
}

// A failed `npm pack` does not run postpack. If that happened previously,
// recover the original manifest from the existing backup before stripping it
// again; never overwrite a good backup with an already-stripped manifest.
const interrupted = existsSync(backupPath);
const raw = interrupted ? readFileSync(backupPath, 'utf-8') : readFileSync(pkgPath, 'utf-8');
if (interrupted) {
  writeFileSync(pkgPath, raw);
  process.stdout.write('[strip-workspace-deps] recovered interrupted prepack\n');
} else {
  writeFileSync(backupPath, raw); // exact bytes so postpack restores cleanly
}

const pkg = JSON.parse(raw);
const before = Object.keys(pkg.devDependencies ?? {});
for (const group of ['dependencies', 'devDependencies', 'peerDependencies']) {
  if (!pkg[group]) continue;
  for (const name of Object.keys(pkg[group])) {
    if (name.startsWith('@qaira/')) delete pkg[group][name];
  }
  if (Object.keys(pkg[group]).length === 0) delete pkg[group];
}
writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');

const stripped = before.filter((n) => n.startsWith('@qaira/'));
process.stdout.write(
  `[strip-workspace-deps] stripped from publish manifest: ${stripped.join(', ')}\n`,
);
