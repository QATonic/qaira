import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { type XrayStepWindow } from '@qaira/shared';

// Extract per-test `pw:api` step windows from the Playwright JSON report.
//
// The report (results.json) the adapter already writes carries
// results[].steps[] with `title`, `category` ('pw:api' for click/fill/goto/…),
// `startTime` (ISO) and `duration` (ms). The CausalityEngine joins HAR request
// wall-clock times against these windows to attribute each request to a step.
//
// We re-read the report independently of the adapter's parse so xray stays a
// decoupled add-on; the shapes are permissive because the reporter has churned.

interface ReportStep {
  title?: string;
  category?: string;
  startTime?: string;
  duration?: number;
  steps?: ReportStep[];
}

interface ReportResult {
  startTime?: string;
  duration?: number;
  status?: string;
  steps?: ReportStep[];
}

interface ReportTest {
  results?: ReportResult[];
}

interface ReportSpec {
  title?: string;
  file?: string;
  tests?: ReportTest[];
}

interface ReportSuite {
  title?: string;
  file?: string;
  specs?: ReportSpec[];
  suites?: ReportSuite[];
}

interface ReportRoot {
  suites?: ReportSuite[];
}

/** One test's step windows, keyed by the same testId convention the HAR uses. */
export interface TestStepWindows {
  testId: string;
  testTitle: string;
  file: string;
  /** Final-attempt status — drives net_runs.is_green without a cross-map. */
  passed: boolean;
  windows: XrayStepWindow[];
}

/** Stable test id: `<relfile>::<title>` (mirrors the fixture/runtime convention). */
export function testIdFor(file: string, title: string): string {
  return `${file.replace(/\\/g, '/')}::${title}`;
}

/**
 * A step's id: its position in the test and its title (`03 click
 * getByTestId('add')`), so `xray show` can print which action a request
 * belongs to. Random ids printed as "step 9QK2ZT" (OpenAI live run).
 */
function stepLabel(index: number, title: string): string {
  // A typed value is part of the title (`Fill "secret" getByLabel(…)`); it
  // can be a password, so it never reaches the label (the redaction corpus).
  const masked = title.replace(
    /^(fill|type|press ?sequentially)(\s+)"(?:[^"\\]|\\.)*"/iu,
    '$1$2"<redacted>"',
  );
  const label = `${String(index + 1).padStart(2, '0')} ${masked.replace(/\s+/gu, ' ').trim()}`;
  return label.length > 80 ? `${label.slice(0, 79)}…` : label;
}

function flattenSteps(steps: ReportStep[] | undefined, out: XrayStepWindow[]): void {
  if (!steps) return;
  for (const s of steps) {
    // Only `pw:api` steps (click/fill/goto/…) define a network-causing window.
    if (s.category === 'pw:api' && typeof s.startTime === 'string') {
      const start = Date.parse(s.startTime);
      if (Number.isFinite(start)) {
        const dur = typeof s.duration === 'number' && s.duration >= 0 ? s.duration : 0;
        out.push({
          stepId: stepLabel(out.length, s.title ?? '(step)'),
          title: s.title ?? '(step)',
          category: s.category,
          startWall: start,
          endWall: start + dur,
        });
      }
    }
    flattenSteps(s.steps, out); // nested steps (expect.toPass etc.)
  }
}

/**
 * Walk a report suite. `describePath` holds the `test.describe` titles above
 * this suite — not the file-level suite's title — so a test's key is
 * `<basename>::<describe › … › title>`, exactly what the step reporter writes
 * from `titlePath().slice(3)` (live test H7: keying by the bare title broke
 * every described test, so runs were never green).
 */
function walkSuite(suite: ReportSuite, acc: TestStepWindows[], describePath: string[]): void {
  for (const spec of suite.specs ?? []) {
    const file = spec.file ?? suite.file ?? '';
    // Always basename so the testId matches the step-reporter sidecar's
    // convention (both use basename) — a relative-vs-basename mismatch would
    // split a test's report-status from its sidecar windows.
    const rel = file ? path.basename(file) : '';
    const title = [...describePath, spec.title ?? '(test)'].join(' › ');
    const test = spec.tests?.[spec.tests.length - 1]; // final attempt
    const finalResult = test?.results?.[test.results.length - 1];
    const windows: XrayStepWindow[] = [];
    flattenSteps(finalResult?.steps, windows);
    windows.sort((a, b) => a.startWall - b.startWall);
    acc.push({
      testId: testIdFor(rel, title),
      testTitle: title,
      file: rel,
      passed: finalResult?.status === 'passed',
      windows,
    });
  }
  for (const child of suite.suites ?? []) {
    walkSuite(child, acc, child.title ? [...describePath, child.title] : describePath);
  }
}

/** Parse all tests' step windows from a Playwright JSON report file. */
export function parseStepWindows(reportPath: string): TestStepWindows[] {
  if (!existsSync(reportPath)) return [];
  let report: ReportRoot;
  try {
    report = JSON.parse(readFileSync(reportPath, 'utf-8')) as ReportRoot;
  } catch {
    return []; // a missing/garbled report just means no step windows → all background
  }
  const acc: TestStepWindows[] = [];
  // Top-level suites are files; their titles are not part of a test's key.
  for (const suite of report.suites ?? []) walkSuite(suite, acc, []);
  return acc;
}

interface SidecarStepLine {
  testId: string;
  title: string;
  category: string;
  startWall: number;
  endWall: number;
}

/**
 * Read per-test step windows from the xray step-reporter's NDJSON sidecar. The
 * built-in json reporter omits step timings, so this sidecar (emitted by
 * xray-step-reporter.mjs) is the real source of `pw:api` windows. Each line is
 * one step; we also need each test's pass/fail status, which DOES live in the
 * report — so the caller passes the report-derived per-test status separately.
 */
export function parseStepSidecar(stepsPath: string): Map<string, XrayStepWindow[]> {
  const byTest = new Map<string, XrayStepWindow[]>();
  if (!existsSync(stepsPath)) return byTest;
  let raw: string;
  try {
    raw = readFileSync(stepsPath, 'utf-8');
  } catch {
    return byTest;
  }
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    let parsed: SidecarStepLine;
    try {
      parsed = JSON.parse(trimmed) as SidecarStepLine;
    } catch {
      continue;
    }
    const list = byTest.get(parsed.testId) ?? [];
    list.push({
      stepId: stepLabel(list.length, parsed.title),
      title: parsed.title,
      category: parsed.category,
      startWall: parsed.startWall,
      endWall: parsed.endWall,
    });
    byTest.set(parsed.testId, list);
  }
  for (const list of byTest.values()) list.sort((a, b) => a.startWall - b.startWall);
  return byTest;
}

/**
 * Combine the report (for each test's pass/fail + the canonical test list) with
 * the step sidecar (for real step windows). When the sidecar has windows for a
 * test, they replace the report's (empty) windows. This is the path the runtime
 * uses; `parseStepWindows` alone stays for the report-only fallback.
 */
export function parseStepWindowsWithSidecar(
  reportPath: string,
  stepsPath: string | undefined,
): TestStepWindows[] {
  const fromReport = parseStepWindows(reportPath);
  if (stepsPath === undefined) return fromReport;
  const sidecar = parseStepSidecar(stepsPath);
  if (sidecar.size === 0) return fromReport;

  // Merge: keep report's pass/passed + test identity; overlay sidecar windows.
  const merged = fromReport.map((t) => {
    const windows = sidecar.get(t.testId);
    return windows !== undefined ? { ...t, windows } : t;
  });
  // Include any sidecar test the report didn't list (defensive — shouldn't
  // happen, but never drop captured steps).
  const seen = new Set(merged.map((t) => t.testId));
  for (const [testId, windows] of sidecar) {
    if (!seen.has(testId)) {
      const title = testId.split('::').slice(1).join('::') || testId;
      merged.push({
        testId,
        testTitle: title,
        file: testId.split('::')[0] ?? '',
        passed: false,
        windows,
      });
    }
  }
  return merged;
}
