#!/usr/bin/env node
// capture-page.mjs — Playwright headless page capture for qaira fix.
//
// Runs in the USER's project (cwd) so it can dynamic-import their
// installed `playwright` package. Reads inputs from env vars:
//   QAIRA_CAPTURE_URL          — target URL (required)
//   QAIRA_CAPTURE_OUTPUT       — output path for {url, html, accessibilityTree} JSON (required)
//   QAIRA_CAPTURE_TIMEOUT_MS   — navigation timeout (default 10_000)
//   QAIRA_CAPTURE_WAIT_UNTIL   — load|domcontentloaded|networkidle (default 'domcontentloaded')
//   QAIRA_CAPTURE_STORAGE_STATE — optional Playwright storage-state file to start signed in
//   QAIRA_CAPTURE_ALLOWED_ORIGINS — optional comma-separated origins; when navigation ends
//                                 anywhere else (a redirect), nothing from that page is returned
//
// Emits the full HTML; truncation to 50KB happens on the Qaira side
// via truncateHtmlSafe so the script stays decoupled from the budget.

import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Resolve `playwright` from the USER's project (process.cwd()), not from
// where this script lives inside Qaira's install dir. A bare
// `import('playwright')` resolves relative to THIS file, so a globally
// installed Qaira can't see the user's local playwright. See axe-runner.mjs
// for the full rationale.
const projectRequire = createRequire(path.join(process.cwd(), 'package.json'));
const importFromProject = async (specifier) => {
  const resolved = projectRequire.resolve(specifier); // throws if not installed
  return import(pathToFileURL(resolved).href);
};

const url = process.env.QAIRA_CAPTURE_URL;
const out = process.env.QAIRA_CAPTURE_OUTPUT;
const timeoutMs = Number.parseInt(process.env.QAIRA_CAPTURE_TIMEOUT_MS ?? '10000', 10);
const waitUntil = process.env.QAIRA_CAPTURE_WAIT_UNTIL ?? 'domcontentloaded';
const storageState = process.env.QAIRA_CAPTURE_STORAGE_STATE || undefined;
const allowedOrigins = (process.env.QAIRA_CAPTURE_ALLOWED_ORIGINS ?? '')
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

if (!url || !out) {
  process.stderr.write(
    'capture-page: QAIRA_CAPTURE_URL and QAIRA_CAPTURE_OUTPUT env vars are required\n',
  );
  process.exit(2);
}

let chromium;
try {
  const pw = await importFromProject('playwright');
  chromium = pw.chromium ?? pw.default?.chromium;
  if (!chromium) throw new Error('playwright resolved but has no chromium export');
} catch (err) {
  process.stderr.write(
    `capture-page: failed to load 'playwright' from project — is it installed? ${err?.message ?? err}\n`,
  );
  process.exit(3);
}

const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext(storageState ? { storageState } : {});
  const page = await context.newPage();
  const response = await page.goto(url, { timeout: timeoutMs, waitUntil });
  // Single-page apps render after DOMContentLoaded: give the network a moment
  // to settle (best effort, bounded) so the DOM has the app's content.
  if (waitUntil !== 'networkidle') {
    await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {});
  }
  if (leftAllowedOrigins(page.url())) {
    process.stderr.write(
      `capture-page: navigation left the allowed origins (ended at ${new URL(page.url()).origin}); nothing was captured\n`,
    );
    process.exit(5);
  }
  const html = await page.content();
  let accessibilityTree = null;
  try {
    accessibilityTree = await page.accessibility.snapshot();
  } catch {
    /* accessibility snapshot is best-effort */
  }
  // url: where navigation ended (a redirect shows); status: the HTTP status,
  // so a 404 page is not mistaken for a real one.
  writeFileSync(
    out,
    JSON.stringify({
      url: page.url(),
      requestedUrl: url,
      status: response?.status() ?? null,
      html,
      accessibilityTree,
    }),
    'utf-8',
  );
} catch (err) {
  process.stderr.write(`capture-page: ${err?.message ?? err}\n`);
  process.exit(4);
} finally {
  await browser.close();
}
