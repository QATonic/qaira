#!/usr/bin/env node
// axe-runner.mjs — deterministic accessibility scan for `qaira a11y`.
//
// Runs in the USER's project (cwd) so it can dynamic-import their
// installed `@axe-core/playwright` + `playwright` packages — Qaira
// bundles neither. Reads inputs from env vars:
//   QAIRA_AXE_URL          — target URL (required)
//   QAIRA_AXE_OUTPUT       — output path for the findings JSON (required)
//   QAIRA_AXE_TIMEOUT_MS   — navigation timeout (default 30_000)
//   QAIRA_AXE_TAGS         — comma-separated axe tags (default wcag2a,wcag2aa)
//   QAIRA_AXE_WAIT_UNTIL   — load|domcontentloaded|networkidle (default 'domcontentloaded')
//
// Emits axe-core's findings (violations + incomplete, each tagged with a
// `kind`: 'violation' | 'incomplete' | 'best_practice') as the
// deterministic source of truth. Exit codes mirror capture-page.mjs:
//   2 = missing env vars
//   3 = @axe-core/playwright or playwright not installed
//   4 = navigation / scan error
//   0 = success (even when violations were found)

import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Resolve a package from the USER's project (process.cwd()), not from
// where this script physically lives (inside Qaira's install dir). With a
// bare `import('playwright')`, Node resolves relative to THIS file — so a
// globally-installed Qaira can't see the user's locally-installed
// playwright. Resolving via a require rooted at the project's package.json
// (falling back to cwd) and importing the resolved file URL fixes that.
const projectRequire = createRequire(path.join(process.cwd(), 'package.json'));
// Resolve from the user's project, but import the BARE specifier so Node
// honors the package's `exports` map (giving the proper ESM shape). We only
// use require.resolve to (a) verify the package exists in the project and
// (b) make the bare import resolvable, by importing the resolved entry and
// reading a named property off it. Returns the live module namespace.
const importFromProject = async (specifier) => {
  const resolved = projectRequire.resolve(specifier); // throws if not installed
  return import(pathToFileURL(resolved).href);
};

const url = process.env.QAIRA_AXE_URL;
const out = process.env.QAIRA_AXE_OUTPUT;
const timeoutMs = Number.parseInt(process.env.QAIRA_AXE_TIMEOUT_MS ?? '30000', 10);
const waitUntil = process.env.QAIRA_AXE_WAIT_UNTIL ?? 'domcontentloaded';
const allowedOrigins = (process.env.QAIRA_AXE_ALLOWED_ORIGINS ?? '')
  .split(',')
  .map((o) => o.trim())
  .filter((o) => o.length > 0);

// Pages may redirect anywhere; when the caller limits origins, refuse to return
// a page from another one (it could be an internal service the browser can reach).
const leftAllowedOrigins = (finalUrl) => {
  if (allowedOrigins.length === 0) return false;
  try {
    return !allowedOrigins.includes(new URL(finalUrl).origin);
  } catch {
    return true;
  }
};
const tags = (process.env.QAIRA_AXE_TAGS ?? 'wcag2a,wcag2aa')
  .split(',')
  .map((t) => t.trim())
  .filter((t) => t.length > 0);

if (!url || !out) {
  process.stderr.write('axe-runner: QAIRA_AXE_URL and QAIRA_AXE_OUTPUT env vars are required\n');
  process.exit(2);
}

let chromium, AxeBuilder;
try {
  // Importing a CJS entry via file URL nests the package's exports under
  // `default`; importing an ESM entry exposes them as named. Read from
  // whichever is present so both layouts work.
  const pw = await importFromProject('playwright');
  chromium = pw.chromium ?? pw.default?.chromium;
  const axe = await importFromProject('@axe-core/playwright');
  AxeBuilder = axe.default ?? axe.AxeBuilder;
  if (!chromium || !AxeBuilder) throw new Error('resolved module missing expected export');
} catch (err) {
  process.stderr.write(
    `axe-runner: failed to load 'playwright' and '@axe-core/playwright' from the project — ` +
      `install them with \`npm i -D @axe-core/playwright\` (which pulls playwright). ` +
      `${err?.message ?? err}\n`,
  );
  process.exit(3);
}

const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(url, { timeout: timeoutMs, waitUntil });
  // Single-page apps render after DOMContentLoaded (live test: an Angular shop
  // scanned as an empty shell, 0 violations vs 27). Let the network settle,
  // best effort and bounded.
  if (waitUntil !== 'networkidle') {
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
  }
  if (leftAllowedOrigins(page.url())) {
    process.stderr.write(
      `axe-runner: navigation left the allowed origins (ended at ${new URL(page.url()).origin}); nothing was scanned\n`,
    );
    process.exit(5);
  }

  const builder = new AxeBuilder({ page });
  if (tags.length > 0) builder.withTags(tags);
  const results = await builder.analyze();

  // axe buckets its findings (https://github.com/dequelabs/axe-core docs):
  //   violations — undeniable WCAG defects (must fix).
  //   incomplete — needs manual review (axe couldn't be certain, e.g.
  //                contrast behind a background image).
  // A rule is a "best practice" (recommendation, not a WCAG break) when
  // its tags include 'best-practice'. We tag each finding with `kind` so
  // the Qaira side can gate on real violations only and label the rest.
  const isBestPractice = (v) => Array.isArray(v.tags) && v.tags.includes('best-practice');
  const tag = (arr, fallbackKind) =>
    (arr ?? []).map((v) => ({ ...v, kind: isBestPractice(v) ? 'best_practice' : fallbackKind }));

  const findings = [
    ...tag(results.violations, 'violation'),
    ...tag(results.incomplete, 'incomplete'),
  ];

  // finalUrl: where navigation ended (a login redirect is reported, not hidden).
  writeFileSync(out, JSON.stringify({ url, finalUrl: page.url(), findings }), 'utf-8');
} catch (err) {
  process.stderr.write(`axe-runner: ${err?.message ?? err}\n`);
  process.exit(4);
} finally {
  await browser.close();
}
