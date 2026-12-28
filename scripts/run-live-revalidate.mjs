#!/usr/bin/env node
/**
 * Dev-only helper to run the live OpenAI re-validation using keys from a
 * .env-style file whose var names may differ from the conventional ones.
 *
 * Reads `docs/.env` (gitignored), maps `openai_api`→OPENAI_API_KEY and
 * `anthropic_api`→ANTHROPIC_API_KEY, and spawns the gated vitest live suite.
 * Key values are injected into the child env only — never written to disk or
 * printed. NOT part of the published package; a local convenience.
 */
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pnpmInvocation } from './lib/pnpm-invocation.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readDotEnv(file) {
  let txt;
  try {
    txt = readFileSync(file, 'utf8');
  } catch {
    return {}; // no .env — fall back to process.env below
  }
  const out = {};
  for (const rawLine of txt.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const name = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    // Strip a single matching pair of surrounding quotes, if present.
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    out[name] = value;
  }
  return out;
}

// Reads a gitignored `.env` at the repo root. Accepts the conventional
// OPENAI_API_KEY/ANTHROPIC_API_KEY names or the lowercase openai_api/anthropic_api.
const vars = readDotEnv(path.join(repoRoot, '.env'));
const openai = process.env['OPENAI_API_KEY'] ?? vars['OPENAI_API_KEY'] ?? vars['openai_api'];
const anthropic =
  process.env['ANTHROPIC_API_KEY'] ?? vars['ANTHROPIC_API_KEY'] ?? vars['anthropic_api'];

if (!openai) {
  process.stderr.write(
    'No OPENAI_API_KEY found. Export it, or put OPENAI_API_KEY=… in a gitignored ./.env\n',
  );
  process.exit(2);
}

// Sanity log: prefix + length only, never the secret.
process.stdout.write(
  `OpenAI key: ${openai.slice(0, 7)}… (len ${openai.length})  ` +
    `Anthropic key: ${anthropic ? anthropic.slice(0, 10) + '… (len ' + anthropic.length + ')' : 'absent'}\n`,
);

const env = {
  ...process.env,
  OPENAI_API_KEY: openai,
  QAIRA_REVALIDATE_PROVIDER: 'openai',
};
if (anthropic) env.ANTHROPIC_API_KEY = anthropic;
if (process.env['QAIRA_REVALIDATE_MODEL'])
  env.QAIRA_REVALIDATE_MODEL = process.env['QAIRA_REVALIDATE_MODEL'];

const pnpm = pnpmInvocation([
  '--filter',
  '@qaira/skills',
  'test',
  'test/live/revalidate-openai.live.test.ts',
]);
const r = spawnSync(pnpm.command, pnpm.args, { cwd: repoRoot, env, stdio: 'inherit' });
process.exit(r.status ?? 1);
