// Postbuild step: copy the page-capture subprocess script into dist/
// so the built runtime can resolve it via defaultCaptureScriptPath().
// tsup only emits .js/.d.ts; the .mjs harness is a static asset.
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = resolve(here, '..', 'src', 'healing', 'scripts', 'capture-page.mjs');
// tsup flattens src/healing/page-capture.ts → dist/index.js, so the
// bundled __dirname is `dist/`. defaultCaptureScriptPath() resolves
// to `dist/healing/scripts/capture-page.mjs`; mirror that here.
const dest = resolve(here, '..', 'dist', 'healing', 'scripts', 'capture-page.mjs');

if (!existsSync(src)) {
  console.error(`[copy-capture-script] source missing: ${src}`);
  process.exit(1);
}

mkdirSync(dirname(dest), { recursive: true });
cpSync(src, dest);
