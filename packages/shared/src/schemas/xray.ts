import { z } from 'zod';

// xray (network capture) schemas — see docs/internal/qaira-v0.4-xray-spec.md.
//
// Two layers live here:
//   1. The RAW-EVENT contract: the NDJSON the in-subprocess capture fixture
//      (xray-fixture.mjs) streams to a sidecar. This is the trust boundary
//      between untyped subprocess JS and the typed runtime — the runtime
//      validates every line against `XrayRawEvent` before using it.
//   2. The ROW schemas for net_runs / net_requests, mirroring the storage-rows
//      pattern (camelCase domain ↔ snake_case columns in the repository).

// ── Enums ─────────────────────────────────────────────────────────────

/** Capture tier: A = Chromium CDP (initiator chains), B = page-events (temporal). */
export const XrayTier = z.enum(['A', 'B']);
export type XrayTier = z.infer<typeof XrayTier>;

export const XrayCaptureLevel = z.enum(['off', 'headers', 'summary', 'full']);
export type XrayCaptureLevel = z.infer<typeof XrayCaptureLevel>;

/** How confidently a request was tied to its causing step. */
export const XrayAttribution = z.enum([
  'initiator', // Tier-A initiator stack tied into a step window
  'temporal', // started inside exactly one open step window
  'temporal_ambiguous', // inside multiple overlapping windows → most-recent
  'background', // no step window (polling/analytics/heartbeats)
]);
export type XrayAttribution = z.infer<typeof XrayAttribution>;

/** Which CDP target produced the request. */
export const XrayTargetType = z.enum(['page', 'iframe', 'service_worker']);
export type XrayTargetType = z.infer<typeof XrayTargetType>;

/** Why/how a body ended up (not) stored. */
export const XrayBodyStatus = z.enum(['stored', 'evicted', 'truncated', 'streaming', 'skipped']);
export type XrayBodyStatus = z.infer<typeof XrayBodyStatus>;

// ── Captured request (HAR → runtime) ──────────────────────────────────
//
// Capture is config-only: a Qaira-owned wrapper config sets
// `use.contextOptions.recordHar`, so Playwright writes a standard HAR for
// every test with ZERO test-file edits (hard rule #10). The runtime parses
// the HAR into these events; attribution is TEMPORAL — each event's wallStart
// is matched against the reporter's per-test/per-step time windows. (HAR has
// no initiator stacks → no Tier-A initiator chains; that's an opt-in fixture,
// deferred. The spec already labels attribution `initiator` vs `temporal`.)
//
// `XrayRequestEvent` is the normalized in-runtime shape the HAR parser emits;
// the CausalityEngine assigns a step, the Normalizer derives identity/hashes.

/** A single captured request/response, parsed from one HAR entry. */
export const XrayRequestEvent = z.object({
  method: z.string(),
  url: z.string(),
  // HAR `_initiator` is coarse (type + optional url); no deep stack. Kept for
  // forward-compat with an opt-in initiator fixture; null for HAR capture.
  initiator: z
    .object({
      type: z.string(), // script|parser|preload|other|...
      url: z.string().nullable().default(null),
    })
    .nullable()
    .default(null),
  status: z.number().int().nullable().default(null),
  errorText: z.string().nullable().default(null), // populated for failed entries
  mime: z.string().nullable().default(null),
  fromServiceWorker: z.boolean().default(false),
  fromDiskCache: z.boolean().default(false),
  // Raw bodies as captured (subject to level/MIME/size gates). The runtime
  // canonicalizes + redacts + hashes these; they never round-trip raw.
  reqBody: z.string().nullable().default(null),
  respBody: z.string().nullable().default(null),
  bodyStatus: XrayBodyStatus.default('skipped'),
  redirects: z.array(z.object({ url: z.string(), status: z.number().int() })).default([]),
  timings: z.record(z.string(), z.number()).default({}), // dns/connect/ttfb/total ms
  wallStart: z.number(), // epoch ms — drives temporal attribution + display
});
export type XrayRequestEvent = z.infer<typeof XrayRequestEvent>;

/** A step boundary parsed from the JSON reporter's `pw:api` steps. */
export const XrayStepWindow = z.object({
  stepId: z.string(),
  title: z.string(),
  category: z.string(), // 'pw:api' | 'test.step' | ...
  startWall: z.number(), // epoch ms
  endWall: z.number(), // epoch ms
});
export type XrayStepWindow = z.infer<typeof XrayStepWindow>;

// ── Storage rows ──────────────────────────────────────────────────────

export const NetRunRow = z.object({
  runId: z.string(),
  workflowId: z.string(),
  testId: z.string(),
  browser: z.string(),
  tier: XrayTier,
  captureLevel: XrayCaptureLevel,
  startedAt: z.string(),
  isGreen: z.boolean().default(false),
  isBaseline: z.boolean().default(false),
});
export type NetRunRow = z.infer<typeof NetRunRow>;

export const NetRequestRow = z.object({
  id: z.string(),
  runId: z.string(),
  stepId: z.string().nullable(),
  attribution: XrayAttribution,
  targetType: XrayTargetType,
  method: z.string(),
  urlRaw: z.string(),
  urlTemplate: z.string(),
  gqlOperation: z.string().nullable(),
  identityKey: z.string(),
  status: z.number().int().nullable(),
  errorText: z.string().nullable(),
  mime: z.string().nullable(),
  reqHash: z.string().nullable(),
  respHash: z.string().nullable(),
  shapeHash: z.string().nullable(),
  reqBodyRef: z.string().nullable(),
  respBodyRef: z.string().nullable(),
  bodyStatus: XrayBodyStatus.nullable(),
  redirectsJson: z.string().nullable(),
  timingsJson: z.string().nullable(),
  initiatorJson: z.string().nullable(),
  wallStart: z.string(),
});
export type NetRequestRow = z.infer<typeof NetRequestRow>;

/** A learned-volatility entry: a (test, identity, field) that may freely vary. */
export const NetVolatilityRow = z.object({
  testId: z.string(),
  identityKey: z.string(),
  jsonPath: z.string(), // '' => presence-level
  kind: z.enum(['value', 'presence']),
  learnedAt: z.string(),
});
export type NetVolatilityRow = z.infer<typeof NetVolatilityRow>;
