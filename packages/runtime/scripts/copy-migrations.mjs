// Postbuild step: copy SQL migration files into dist/ so the published runtime
// can resolve them via DEFAULT_MIGRATIONS_DIR. tsup only emits .js/.d.ts.
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const src = resolve(here, '..', 'src', 'storage', 'migrations');
// tsup flattens src/storage/db.ts -> dist/index.js, so the bundled
// __dirname is `dist/` — DEFAULT_MIGRATIONS_DIR resolves to `dist/migrations`.
// We mirror that here so the resolved path exists at runtime.
const dest = resolve(here, '..', 'dist', 'migrations');

if (!existsSync(src)) {
  console.error(`[copy-migrations] source missing: ${src}`);
  process.exit(1);
}

mkdirSync(dest, { recursive: true });
cpSync(src, dest, { recursive: true });
