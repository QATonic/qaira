#!/usr/bin/env node
// capture-screenshot.mjs — Playwright headless screenshot capture for
// W6-T2 (visual baselines). Runs in the user's project so it can
// dynamic-import their installed `playwright` package.
//
// Reads inputs from env vars:
//   QAIRA_SCREENSHOT_URL          — full URL to navigate to (required)
//   QAIRA_SCREENSHOT_OUTPUT       — file path to write the PNG (required)
//   QAIRA_SCREENSHOT_VIEWPORT_W   — viewport width (required, integer)
//   QAIRA_SCREENSHOT_VIEWPORT_H   — viewport height (required, integer)
//   QAIRA_SCREENSHOT_TIMEOUT_MS   — navigation timeout (default 15_000)
//   QAIRA_SCREENSHOT_WAIT_UNTIL   — load|domcontentloaded|networkidle
//                                   (default 'networkidle' — stable for
//                                    visual diffs)
//   QAIRA_SCREENSHOT_FULL_PAGE    — '1' for fullPage (default '1')
//
// Per BuildPlan W6-T2: page.screenshot({ animations: 'disabled' }) is
// used unconditionally for stability — same input → same PNG → same SHA.

import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

// Resolve `playwright` from the USER's project (process.cwd()), not from
// where this script lives in Qaira's install dir. See axe-runner.mjs for
// the full rationale (a bare import resolves relative to this file, so a
// global Qaira can't see the user's local playwright).
const projectRequire = createRequire(path.join(process.cwd(), 'package.json'));
const importFromProject = async (specifier) => {
  const resolved = projectRequire.resolve(specifier);
  return import(pathToFileURL(resolved).href);
};

const url = process.env.QAIRA_SCREENSHOT_URL;
const out = process.env.QAIRA_SCREENSHOT_OUTPUT;
const w = Number.parseInt(process.env.QAIRA_SCREENSHOT_VIEWPORT_W ?? '', 10);
const h = Number.parseInt(process.env.QAIRA_SCREENSHOT_VIEWPORT_H ?? '', 10);

if (!url || !out || !Number.isFinite(w) || !Number.isFinite(h)) {
  process.stderr.write(
    'capture-screenshot: QAIRA_SCREENSHOT_URL/OUTPUT/VIEWPORT_W/VIEWPORT_H all required\n',
  );
  process.exit(2);
}

const timeoutMs = Number.parseInt(process.env.QAIRA_SCREENSHOT_TIMEOUT_MS ?? '15000', 10);
const waitUntil = process.env.QAIRA_SCREENSHOT_WAIT_UNTIL ?? 'networkidle';
const fullPage = process.env.QAIRA_SCREENSHOT_FULL_PAGE !== '0';

let chromium;
try {
  const pw = await importFromProject('playwright');
  chromium = pw.chromium ?? pw.default?.chromium;
  if (!chromium) throw new Error('playwright resolved but has no chromium export');
} catch (err) {
  process.stderr.write(
    `capture-screenshot: failed to load 'playwright' from project — is it installed? ${err?.message ?? err}\n`,
  );
  process.exit(3);
}

const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({
    viewport: { width: w, height: h },
    // Disable animations + reduce motion for screenshot stability.
    reducedMotion: 'reduce',
  });
  const page = await context.newPage();
  await page.goto(url, { timeout: timeoutMs, waitUntil });
  const buffer = await page.screenshot({
    type: 'png',
    fullPage,
    animations: 'disabled',
    caret: 'hide',
  });
  writeFileSync(out, buffer);
  // Where navigation ended, so a login redirect is reported rather than
  // recorded as the requested page.
  writeFileSync(`${out}.final-url`, page.url(), 'utf-8');
} catch (err) {
  process.stderr.write(`capture-screenshot: ${err?.message ?? err}\n`);
  process.exit(4);
} finally {
  await browser.close();
}
