// Postbuild step: copy the visual capture-screenshot.mjs script into
// dist/ so the bundled runtime can resolve it via
// defaultCaptureScriptPath() in src/visual/snapshot-capture.ts.
// tsup only emits .js/.d.ts; the .mjs harness is a static asset.
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = resolve(here, '..', 'src', 'visual', 'scripts', 'capture-screenshot.mjs');
// tsup flattens src/visual/snapshot-capture.ts → dist/index.js, so the
// bundled __dirname is `dist/`. defaultCaptureScriptPath() resolves
// to `dist/visual/scripts/capture-screenshot.mjs`; mirror that here.
const dest = resolve(here, '..', 'dist', 'visual', 'scripts', 'capture-screenshot.mjs');

if (!existsSync(src)) {
  console.error(`[copy-visual-script] source missing: ${src}`);
  process.exit(1);
}

mkdirSync(dirname(dest), { recursive: true });
cpSync(src, dest);
