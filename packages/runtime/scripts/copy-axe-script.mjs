// Postbuild step: copy the axe-runner subprocess script into dist/ so
// the built runtime can resolve it via defaultAxeScriptPath().
// tsup only emits .js/.d.ts; the .mjs harness is a static asset.
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = resolve(here, '..', 'src', 'a11y', 'scripts', 'axe-runner.mjs');
// tsup flattens src/a11y/run-axe.ts → dist/index.js, so the bundled
// __dirname is `dist/`. defaultAxeScriptPath() resolves to
// `dist/a11y/scripts/axe-runner.mjs`; mirror that here.
const dest = resolve(here, '..', 'dist', 'a11y', 'scripts', 'axe-runner.mjs');

if (!existsSync(src)) {
  console.error(`[copy-axe-script] source missing: ${src}`);
  process.exit(1);
}

mkdirSync(dirname(dest), { recursive: true });
cpSync(src, dest);
