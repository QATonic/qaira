// Postbuild: copy *.template files into dist/templates/ so renderQairaMd()
// can resolve them at runtime. tsup only emits .js/.d.ts.
import { cpSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = resolve(here, '..', 'src', 'templates');
// tsup flattens src/templates/render.ts -> dist/index.js, so the bundled
// __dirname is `dist/` — DEFAULT_TEMPLATES_DIR resolves to `dist/`. We copy
// .template files to dist/ root so the resolved path lines up at runtime.
const dest = resolve(here, '..', 'dist');

if (!existsSync(src)) {
  console.error(`[copy-templates] source missing: ${src}`);
  process.exit(1);
}

mkdirSync(dest, { recursive: true });

// Copy only .template files; .ts files are already handled by tsup.
for (const entry of readdirSync(src, { withFileTypes: true })) {
  if (entry.isFile() && entry.name.endsWith('.template')) {
    cpSync(resolve(src, entry.name), resolve(dest, entry.name));
  }
}
