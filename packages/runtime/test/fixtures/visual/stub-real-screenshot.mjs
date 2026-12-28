#!/usr/bin/env node
// Real-PNG stub for snapshot-check tests (W6-T5). Unlike the byte-
// stable stub-screenshot.mjs (which produces a 36-byte synthetic
// payload that's NOT a decodable PNG), this fixture writes a valid
// solid-color PNG of the requested viewport dimensions — required by
// runVisualCheck / diffImages because pngjs has to decode it.
//
// Mirrors the env contract of the real capture-screenshot.mjs:
//   QAIRA_SCREENSHOT_URL, QAIRA_SCREENSHOT_OUTPUT,
//   QAIRA_SCREENSHOT_VIEWPORT_W, QAIRA_SCREENSHOT_VIEWPORT_H
// + stub-only knobs:
//   QAIRA_STUB_REAL_COLOR — RGBA hex (e.g. "ff0000ff" for solid red).
//                           Default white.
//   QAIRA_STUB_REAL_BAND  — when set to "1", paints a 20px-wide band
//                           in QAIRA_STUB_REAL_BAND_COLOR (default
//                           red) on the LEFT edge — useful for
//                           tests that need a NON-trivial diff
//                           against a clean baseline.

import { writeFileSync } from 'node:fs';
import { PNG } from 'pngjs';

const url = process.env.QAIRA_SCREENSHOT_URL;
const out = process.env.QAIRA_SCREENSHOT_OUTPUT;
const w = Number.parseInt(process.env.QAIRA_SCREENSHOT_VIEWPORT_W ?? '', 10);
const h = Number.parseInt(process.env.QAIRA_SCREENSHOT_VIEWPORT_H ?? '', 10);
if (!url || !out || !Number.isFinite(w) || !Number.isFinite(h)) {
  process.stderr.write('stub-real-screenshot: required env vars missing\n');
  process.exit(2);
}

function parseRgba(hex, fallback) {
  if (!hex) return fallback;
  const m = /^([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.trim());
  if (!m) return fallback;
  return [
    Number.parseInt(m[1], 16),
    Number.parseInt(m[2], 16),
    Number.parseInt(m[3], 16),
    Number.parseInt(m[4], 16),
  ];
}

const baseColor = parseRgba(process.env.QAIRA_STUB_REAL_COLOR, [255, 255, 255, 255]);
const bandColor = parseRgba(process.env.QAIRA_STUB_REAL_BAND_COLOR, [255, 0, 0, 255]);
const drawBand = process.env.QAIRA_STUB_REAL_BAND === '1';

const png = new PNG({ width: w, height: h });
for (let y = 0; y < h; y++) {
  for (let x = 0; x < w; x++) {
    const idx = (y * w + x) * 4;
    const c = drawBand && x < 20 ? bandColor : baseColor;
    png.data[idx] = c[0];
    png.data[idx + 1] = c[1];
    png.data[idx + 2] = c[2];
    png.data[idx + 3] = c[3];
  }
}

writeFileSync(out, PNG.sync.write(png));
// QAIRA_STUB_FINAL_URL — where navigation "ended", written to the same
// `.final-url` sidecar the real capture-screenshot.mjs writes.
writeFileSync(`${out}.final-url`, process.env.QAIRA_STUB_FINAL_URL ?? url, 'utf-8');
process.exit(0);
