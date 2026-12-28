#!/usr/bin/env node
// Deterministic stub for captureVisualBaselines tests. Mirrors the
// env contract of the real capture-screenshot.mjs:
//   QAIRA_SCREENSHOT_URL, QAIRA_SCREENSHOT_OUTPUT,
//   QAIRA_SCREENSHOT_VIEWPORT_W, QAIRA_SCREENSHOT_VIEWPORT_H
// + stub-only knobs:
//   QAIRA_STUB_SCREENSHOT_EXIT — exit code (default 0)
//   QAIRA_STUB_SCREENSHOT_OMIT — when set, exit 0 without writing
//   QAIRA_STUB_SCREENSHOT_EMPTY — when set, write a 0-byte file
//   QAIRA_STUB_SCREENSHOT_DRIFT — when set, embed a wall-clock byte
//                                 so two runs produce different SHAs
//                                 (used to assert determinism)
//
// For determinism (W6-T2 exit criterion), the stub composes the PNG
// payload from a fixed prefix + the URL + dims hashed in. Same inputs
// → same bytes → same SHA-256.

import { writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const url = process.env.QAIRA_SCREENSHOT_URL;
const out = process.env.QAIRA_SCREENSHOT_OUTPUT;
const w = process.env.QAIRA_SCREENSHOT_VIEWPORT_W;
const h = process.env.QAIRA_SCREENSHOT_VIEWPORT_H;
if (!url || !out || !w || !h) {
  process.stderr.write('stub-screenshot: required env vars missing\n');
  process.exit(2);
}

const exit = Number.parseInt(process.env.QAIRA_STUB_SCREENSHOT_EXIT ?? '0', 10);

if (process.env.QAIRA_STUB_SCREENSHOT_OMIT) {
  process.exit(exit);
}

if (process.env.QAIRA_STUB_SCREENSHOT_EMPTY) {
  writeFileSync(out, '');
  process.exit(exit);
}

// Build a tiny "PNG" payload that's NOT a real PNG but is byte-stable
// per (url, w, h). The real adapter just hashes the file bytes — it
// doesn't decode. Drift-mode injects Date.now() to break determinism
// for negative-test purposes.
const driftSuffix = process.env.QAIRA_STUB_SCREENSHOT_DRIFT ? `:drift:${Date.now()}` : '';
const seed = `qaira-stub-png:${url}:${w}x${h}${driftSuffix}`;
const payload = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47]), // \x89 PNG header start
  createHash('sha256').update(seed).digest(),
]);

writeFileSync(out, payload);
// Simulate a redirect: the real script records where navigation ended.
if (process.env.QAIRA_STUB_FINAL_URL) {
  writeFileSync(`${out}.final-url`, process.env.QAIRA_STUB_FINAL_URL);
}
process.exit(exit);
