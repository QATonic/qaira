#!/usr/bin/env node

// Build first: use the same bundled generator as init, never a second schema definition.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { createConfigJsonSchemas } from '../dist/config-schema.js';

const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mode = process.argv[2] ?? '--dist';
if (!['--dist', '--write-docs', '--check'].includes(mode) || process.argv.length > 3) {
  throw new Error('Usage: node scripts/config-schemas.mjs [--dist|--write-docs|--check]');
}
const target =
  mode === '--dist'
    ? path.join(cliDir, 'dist', 'schemas')
    : path.resolve(cliDir, '..', '..', 'docs', 'schemas');

for (const [name, schema] of Object.entries(createConfigJsonSchemas())) {
  const destination = path.join(target, name);
  if (mode === '--check') {
    if (!isDeepStrictEqual(JSON.parse(readFileSync(destination, 'utf8')), schema)) {
      throw new Error(`${name} is stale. Run pnpm build && pnpm schemas:write, then format.`);
    }
  } else {
    mkdirSync(target, { recursive: true });
    writeFileSync(destination, JSON.stringify(schema, null, 2) + '\n');
  }
}
process.stdout.write(`Configuration schemas: ${mode} passed.\n`);
