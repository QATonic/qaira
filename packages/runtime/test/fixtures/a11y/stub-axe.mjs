#!/usr/bin/env node
// Stub for runAxe tests — emits a fixed violations JSON without needing
// @axe-core/playwright. Reads the same env contract as axe-runner.mjs:
//   QAIRA_AXE_URL, QAIRA_AXE_OUTPUT, QAIRA_AXE_TIMEOUT_MS, QAIRA_AXE_TAGS
// Plus stub-only knobs:
//   QAIRA_STUB_AXE_EXIT          — exit code (default 0; use 3 for deps_missing)
//   QAIRA_STUB_AXE_OMIT_OUTPUT   — exit without writing (no_output path)
//   QAIRA_STUB_AXE_BAD_JSON      — write garbage (invalid_json path)
//   QAIRA_STUB_AXE_EMPTY         — write an empty findings array (clean scan)
//   QAIRA_STUB_AXE_LEGACY_SHAPE  — emit the old { url, violations } shape
//                                  (exercises run-axe's back-compat fallback)
//   QAIRA_STUB_AXE_WITH_BUCKETS  — also include one incomplete + one
//                                  best_practice finding (bucket coverage)

import { writeFileSync } from 'node:fs';

const url = process.env.QAIRA_AXE_URL;
const out = process.env.QAIRA_AXE_OUTPUT;
if (!url || !out) {
  process.stderr.write('stub-axe: required env vars missing\n');
  process.exit(2);
}

const exit = Number.parseInt(process.env.QAIRA_STUB_AXE_EXIT ?? '0', 10);
if (exit !== 0) {
  process.stderr.write('stub-axe: simulated failure\n');
  process.exit(exit);
}
if (process.env.QAIRA_STUB_AXE_OMIT_OUTPUT) process.exit(0);
if (process.env.QAIRA_STUB_AXE_BAD_JSON) {
  writeFileSync(out, 'not-json{', 'utf-8');
  process.exit(0);
}

const baseViolations = [
  {
    kind: 'violation',
    id: 'color-contrast',
    impact: 'serious',
    description: 'Elements must meet minimum color contrast ratio thresholds',
    help: 'Elements must have sufficient color contrast',
    helpUrl: 'https://dequeuniversity.com/rules/axe/4.8/color-contrast',
    tags: ['wcag2aa', 'wcag143'],
    nodes: [
      {
        html: '<a class="link" href="/x">low contrast</a>',
        target: ['.link'],
        failureSummary: 'Fix: foreground/background contrast 2.1:1, expected 4.5:1',
      },
    ],
  },
  {
    kind: 'violation',
    id: 'image-alt',
    impact: 'critical',
    description: 'Images must have alternate text',
    help: 'Images must have alternate text',
    helpUrl: 'https://dequeuniversity.com/rules/axe/4.8/image-alt',
    tags: ['wcag2a', 'wcag111'],
    nodes: [
      {
        html: '<img src="/logo.png">',
        target: ['img'],
        failureSummary: 'Fix: add an alt attribute',
      },
    ],
  },
];

const bucketFindings = [
  {
    kind: 'incomplete',
    id: 'color-contrast',
    impact: 'serious',
    description: 'Elements must meet minimum color contrast ratio thresholds',
    help: 'Elements must have sufficient color contrast',
    helpUrl: 'https://dequeuniversity.com/rules/axe/4.8/color-contrast',
    tags: ['wcag2aa', 'wcag143'],
    nodes: [
      {
        html: '<span style="background-image:url(/bg.png)">over image</span>',
        target: ['.hero span'],
        failureSummary: 'Unable to determine contrast — element has a background image',
      },
    ],
  },
  {
    kind: 'best_practice',
    id: 'region',
    impact: 'moderate',
    description: 'All page content should be contained by landmarks',
    help: 'All page content should be contained by landmarks',
    helpUrl: 'https://dequeuniversity.com/rules/axe/4.8/region',
    tags: ['cat.keyboard', 'best-practice'],
    nodes: [
      {
        html: '<div class="floating">orphan content</div>',
        target: ['.floating'],
        failureSummary: 'Fix: wrap this content in a landmark region',
      },
    ],
  },
];

const findings = process.env.QAIRA_STUB_AXE_EMPTY
  ? []
  : process.env.QAIRA_STUB_AXE_WITH_BUCKETS
    ? [...baseViolations, ...bucketFindings]
    : baseViolations;

// Legacy shape: emit a bare { url, violations } with NO `kind` field, to
// exercise run-axe.ts's back-compat fallback (defaults each to 'violation').
if (process.env.QAIRA_STUB_AXE_LEGACY_SHAPE) {
  const violations = findings
    .filter((f) => f.kind === 'violation')
    .map(({ kind: _kind, ...rest }) => rest);
  writeFileSync(out, JSON.stringify({ url, violations }), 'utf-8');
  process.exit(0);
}

writeFileSync(out, JSON.stringify({ url, findings }), 'utf-8');
process.exit(0);
