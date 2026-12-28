import type { XrayAttribution, XrayRequestEvent, XrayStepWindow } from '@qaira/shared';

// CausalityEngine — attribute every captured request to the test step that
// (most likely) caused it, or to `background`.
//
// Capture is HAR-based (no initiator stacks), so attribution is TEMPORAL: a
// request is tied to a step whose [startWall, endWall + quiescence] window
// contains the request's wallStart. The spec's priority rules collapse to:
//
//   1. Initiator chain — N/A for HAR capture (no stacks). Reserved for the
//      opt-in initiator fixture; the field is plumbed but always null here.
//   2/3. Temporal — request started inside exactly one window → that step
//      (`temporal`); inside several overlapping windows → the most recent
//      step by startWall (`temporal_ambiguous`).
//   4. Otherwise → `background` (pollers/analytics/heartbeats), captured but
//      excluded from diffs by default.
//
// Pure and deterministic: same inputs → same output. No I/O, no clock reads.

export interface AttributedRequest {
  event: XrayRequestEvent;
  stepId: string | null; // null => background/setup
  attribution: XrayAttribution;
}

export interface AttributeOptions {
  /** Quiet tail (ms) appended to each window to catch trailing responses. */
  quiescenceMs?: number;
  /** Hard cap (ms) on how far past a window's end a request may still attach. */
  maxWindowMs?: number;
}

const DEFAULT_QUIESCENCE_MS = 500;
const DEFAULT_MAX_WINDOW_MS = 15_000;

/**
 * Attribute a run's requests to its step windows.
 *
 * @param requests captured requests (any order; we don't mutate them)
 * @param windows the test's `pw:api` step windows (any order)
 */
export function attributeRequests(
  requests: readonly XrayRequestEvent[],
  windows: readonly XrayStepWindow[],
  opts: AttributeOptions = {},
): AttributedRequest[] {
  const quiescence = opts.quiescenceMs ?? DEFAULT_QUIESCENCE_MS;
  const maxWindow = opts.maxWindowMs ?? DEFAULT_MAX_WINDOW_MS;

  // Pre-compute effective [start, end] per window, bounded by maxWindow.
  const effective = windows.map((w) => {
    const rawEnd = w.endWall + quiescence;
    const cappedEnd = Math.min(rawEnd, w.startWall + maxWindow);
    return { stepId: w.stepId, start: w.startWall, end: Math.max(cappedEnd, w.startWall) };
  });

  return requests.map((event) => {
    const t = event.wallStart;
    // Every window whose effective span contains the request start.
    const containing = effective.filter((w) => t >= w.start && t <= w.end);

    if (containing.length === 0) {
      return { event, stepId: null, attribution: 'background' as const };
    }
    if (containing.length === 1) {
      return { event, stepId: containing[0]!.stepId, attribution: 'temporal' as const };
    }
    // Overlapping windows → most recent (latest start), flagged ambiguous.
    const winner = containing.reduce((a, b) => (b.start > a.start ? b : a));
    return { event, stepId: winner.stepId, attribution: 'temporal_ambiguous' as const };
  });
}
