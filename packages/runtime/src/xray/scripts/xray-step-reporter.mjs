// Qaira xray STEP reporter — runs inside the Playwright subprocess.
//
// Playwright's built-in `json` reporter does NOT serialize per-step timings, so
// Qaira can't recover the `pw:api` step windows it needs to attribute network
// requests to the test action that caused them. This tiny reporter fills that
// gap: it records every step's (testId, title, category, start, end) wall-clock
// window to an NDJSON sidecar. It captures NO network — that's recordHar's job —
// so it's a pure, side-effect-free observer that coexists with `--reporter=json`.
//
// The sidecar path comes from env (QAIRA_XRAY_STEPS_PATH). One NDJSON line per
// step: {testId, title, category, startWall, endWall}. The runtime's
// step-windows parser reads this instead of the (step-less) JSON report.

import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

class XrayStepReporter {
  constructor() {
    this.out = process.env.QAIRA_XRAY_STEPS_PATH ?? '';
    if (this.out) {
      try {
        mkdirSync(path.dirname(this.out), { recursive: true });
      } catch {
        /* best-effort */
      }
    }
  }

  // Stable test id matching the report parser's convention exactly:
  // `<basename>::<title>`. The report parser uses path.basename for the file
  // part, so we must too, or the sidecar-window merge won't match by testId.
  _testId(test) {
    const file = test.location?.file ?? '';
    const base = file ? path.basename(file) : '';
    const title = test.titlePath ? test.titlePath().slice(3).join(' › ') : test.title;
    return `${base}::${title}`;
  }

  onStepEnd(test, _result, step) {
    if (!this.out) return;
    // Only `pw:api` steps (click/fill/goto/…) define a network-causing window.
    if (step.category !== 'pw:api') return;
    const start =
      step.startTime instanceof Date ? step.startTime.getTime() : Date.parse(step.startTime);
    if (!Number.isFinite(start)) return;
    const dur = typeof step.duration === 'number' && step.duration >= 0 ? step.duration : 0;
    const line = {
      testId: this._testId(test),
      title: step.title ?? '(step)',
      category: step.category,
      startWall: start,
      endWall: start + dur,
    };
    try {
      appendFileSync(this.out, JSON.stringify(line) + '\n', 'utf-8');
    } catch {
      /* never let a reporting write failure affect the run */
    }
  }
}

export default XrayStepReporter;
