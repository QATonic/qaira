// Postbuild step (W10-T5): mirror @qaira/runtime's static assets
// into packages/cli/dist/. Since we now bundle the runtime source
// into the cli's dist/index.js, the runtime's __dirname-based path
// helpers (defaultCaptureScriptPath, DEFAULT_MIGRATIONS_DIR, …)
// resolve relative to packages/cli/dist/ at runtime — so the
// assets must live there too.
//
// Mirror of:
//   ../runtime/scripts/copy-migrations.mjs
//   ../runtime/scripts/copy-capture-script.mjs
//   ../runtime/scripts/copy-visual-script.mjs
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const cliDist = resolve(here, '..', 'dist');
const runtimeSrc = resolve(here, '..', '..', 'runtime', 'src');

const assets = [
  // src in runtime → relative dest under dist/
  ['storage/migrations', 'migrations', { recursive: true }],
  ['healing/scripts/capture-page.mjs', 'healing/scripts/capture-page.mjs'],
  ['visual/scripts/capture-screenshot.mjs', 'visual/scripts/capture-screenshot.mjs'],
  ['a11y/scripts/axe-runner.mjs', 'a11y/scripts/axe-runner.mjs'],
  ['xray/scripts/xray-step-reporter.mjs', 'xray/scripts/xray-step-reporter.mjs'],
];

for (const [srcRel, destRel, opts = {}] of assets) {
  const src = resolve(runtimeSrc, srcRel);
  const dest = resolve(cliDist, destRel);
  if (!existsSync(src)) {
    console.error(`[copy-runtime-assets] missing source: ${src}`);
    process.exitCode = 1;
    continue;
  }
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(src, dest, { recursive: opts.recursive === true });
  process.stdout.write(`[copy-runtime-assets] ${srcRel} → dist/${destRel}\n`);
}
