// Postbuild step: copy the xray step-reporter into dist/ so the built runtime
// can reference it as a Playwright reporter. tsup emits only .js/.d.ts; the
// .mjs reporter is a static asset loaded by the Playwright subprocess.
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const srcDir = resolve(here, '..', 'src', 'xray', 'scripts');
// The xray entry bundles to dist/xray/index.js, so wrapper-config resolves its
// asset at dist/xray/scripts/*. Mirror that here.
const destDir = resolve(here, '..', 'dist', 'xray', 'scripts');

const assets = ['xray-step-reporter.mjs'];

mkdirSync(destDir, { recursive: true });
for (const name of assets) {
  const src = resolve(srcDir, name);
  if (!existsSync(src)) {
    console.error(`[copy-xray-scripts] source missing: ${src}`);
    process.exit(1);
  }
  cpSync(src, resolve(destDir, name));
}
