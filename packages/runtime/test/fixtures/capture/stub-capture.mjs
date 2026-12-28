#!/usr/bin/env node
// Stub for capturePageSnapshot tests — emits a fixed snapshot JSON
// without needing playwright installed. Reads the same env contract
// as the real capture-page.mjs:
//   QAIRA_CAPTURE_URL, QAIRA_CAPTURE_OUTPUT, QAIRA_CAPTURE_TIMEOUT_MS
// Plus stub-only knobs:
//   QAIRA_STUB_CAPTURE_HTML  — body HTML to embed (defaults to a 60KB
//                              filler so we exercise the truncation path)
//   QAIRA_STUB_CAPTURE_EXIT  — exit code (defaults 0)
//   QAIRA_STUB_CAPTURE_OMIT_OUTPUT — when set, exit 0 without writing
//                                    (covers no_output error path)
//   QAIRA_STUB_CAPTURE_BAD_JSON — when set, write garbage instead of JSON
//   QAIRA_STUB_CAPTURE_ECHO_STORAGE — when set, the HTML is the storage-state
//                                     path the capture received

import { writeFileSync } from 'node:fs';

const url = process.env.QAIRA_CAPTURE_URL;
const out = process.env.QAIRA_CAPTURE_OUTPUT;
if (!url || !out) {
  process.stderr.write('stub-capture: required env vars missing\n');
  process.exit(2);
}

const exit = Number.parseInt(process.env.QAIRA_STUB_CAPTURE_EXIT ?? '0', 10);

if (process.env.QAIRA_STUB_CAPTURE_OMIT_OUTPUT) {
  process.exit(exit);
}

if (process.env.QAIRA_STUB_CAPTURE_BAD_JSON) {
  writeFileSync(out, 'not-json{', 'utf-8');
  process.exit(exit);
}

const html = process.env.QAIRA_STUB_CAPTURE_ECHO_STORAGE
  ? `<p>${process.env.QAIRA_CAPTURE_STORAGE_STATE ?? 'unset'}</p>`
  : (process.env.QAIRA_STUB_CAPTURE_HTML ??
    // Default: ~80KB so capturePageSnapshot exercises truncateHtmlSafe.
    // We embed real-looking tags so the truncator's mid-tag check has
    // something to anchor to.
    '<html><body>' +
      Array.from({ length: 2000 }, (_, i) => `<button data-testid="btn-${i}">go</button>`).join(
        '',
      ) +
      '</body></html>');

writeFileSync(
  out,
  JSON.stringify({
    url,
    html,
    accessibilityTree: { role: 'main', name: 'stub' },
  }),
  'utf-8',
);
process.exit(exit);
