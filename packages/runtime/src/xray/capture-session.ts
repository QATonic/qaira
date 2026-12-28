import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  ulid,
  NetRunRow,
  NetRequestRow,
  type XrayCaptureLevel,
  type XrayRequestEvent,
} from '@qaira/shared';
import type { SqliteDatabase } from '../storage/sqlite.js';
import type { AuditLogger } from '../audit/audit-logger.js';
import { NetRunsRepository } from '../storage/repositories/net-runs.js';
import { NetRequestsRepository } from '../storage/repositories/net-requests.js';
import { NetBodiesRepository } from '../storage/repositories/net-bodies.js';
import { parseHarFile } from './har-parser.js';
import { parseStepWindowsWithSidecar, testIdFor } from './step-windows.js';
import { attributeRequests, type AttributedRequest } from './causality-engine.js';
import {
  normalizeRequest,
  parseRedactionRules,
  redactUrl,
  redactUrlsInText,
  type RedactionRule,
} from './normalizer.js';
import { VolatilityLearner } from './volatility.js';

// CaptureSession — the in-process orchestration that turns a finished xray run
// (a HAR file + the JSON report) into persisted net_runs / net_requests /
// net_bodies, then appends an `xray.capture` audit event.
//
// Phase 1: HAR-based capture, temporal attribution, minimal identity (the full
// normalizer + diff are Phase 2). One net_run is created per test that produced
// network; requests are attributed to that test's step windows.

export interface CaptureSessionDeps {
  db: SqliteDatabase;
  auditLogger: AuditLogger;
}

export interface IngestCaptureOptions {
  workflowId: string;
  /**
   * Absolute path to the run-wide HAR. Wrappers from before per-test HARs
   * wrote here; it now only holds traffic when the map below is absent.
   */
  harPath: string;
  /** NDJSON map of per-test HAR files written by the wrapper config. */
  harMapPath?: string;
  /** Absolute path to the Playwright JSON report (results.json). */
  reportPath: string;
  /** Optional NDJSON step sidecar (from the xray step-reporter) for real windows. */
  stepsPath?: string;
  browser: string; // chromium|firefox|webkit
  level: XrayCaptureLevel;
  quiescenceMs?: number;
  volatileParams?: readonly string[];
  /** JSONPath-lite rules (`$.password`, `$..creditCard`) redacted before hashing. */
  redact?: readonly string[];
  startedAt?: string;
}

export interface IngestCaptureResult {
  runIds: string[];
  requestCount: number;
}

export class CaptureSession {
  private readonly netRuns: NetRunsRepository;
  private readonly netRequests: NetRequestsRepository;
  private readonly netBodies: NetBodiesRepository;
  private readonly volatilityLearner: VolatilityLearner;

  constructor(private readonly deps: CaptureSessionDeps) {
    this.netRuns = new NetRunsRepository(deps.db);
    this.netRequests = new NetRequestsRepository(deps.db);
    this.netBodies = new NetBodiesRepository(deps.db);
    this.volatilityLearner = new VolatilityLearner(deps.db);
  }

  /**
   * Ingest a finished run's HARs + report. The wrapper records one HAR per test
   * and maps each to its test id, so a mapped test owns exactly its own
   * traffic. Unmapped traffic (or a run-wide HAR from an older wrapper) is
   * bucketed to tests by their step windows: a request that falls in a test's window-span belongs to
   * that test; requests outside every test's span are attributed to that test's
   * `background` only if they still fall in its outer [firstStep, lastStep]
   * envelope, else dropped from per-test runs (true cross-test noise).
   */
  ingest(opts: IngestCaptureOptions): IngestCaptureResult {
    const startedAt = opts.startedAt ?? new Date().toISOString();
    const harMap = readHarMap(opts.harMapPath);
    // Traffic not tied to a test (the legacy single HAR, contexts opened
    // outside a test) is still attributed by time below.
    const events = sortByStart([
      ...parseHarFile(opts.harPath),
      ...harMap.unmapped.flatMap((har) => parseHarFile(har)),
    ]);
    const perTest = parseStepWindowsWithSidecar(opts.reportPath, opts.stepsPath);
    const tier = opts.browser === 'chromium' ? ('A' as const) : ('B' as const);
    const volatileParams = opts.volatileParams ?? [];
    const redactionRules = parseRedactionRules(opts.redact ?? []);

    const runIds: string[] = [];
    let requestCount = 0;
    const greenTests = new Set<string>();

    // With a single shared HAR, bucket events to the test whose window-envelope
    // contains them. Tests with no steps still get a run (envelope = whole HAR).
    // A test with its own HARs (one per test, see wrapper-config) owns exactly
    // that traffic, so nothing bleeds in from a neighbouring test.
    for (const test of perTest) {
      const ownHars = harMap.byTest.get(test.testId);
      const envelope = windowEnvelope(test.windows);
      const testEvents =
        ownHars !== undefined
          ? sortByStart(ownHars.flatMap((har) => parseHarFile(har)))
          : envelope === null
            ? perTest.length === 1
              ? events // only one test → it owns all traffic
              : []
            : events.filter((e) => e.wallStart >= envelope.start && e.wallStart <= envelope.end);
      if (testEvents.length === 0 && perTest.length > 1) continue;

      const attributed = attributeRequests(
        testEvents,
        test.windows,
        opts.quiescenceMs !== undefined ? { quiescenceMs: opts.quiescenceMs } : {},
      );

      const runId = ulid();
      const isGreen = test.passed;
      this.netRuns.create(
        NetRunRow.parse({
          runId,
          workflowId: opts.workflowId,
          testId: test.testId,
          browser: opts.browser,
          tier,
          captureLevel: opts.level,
          startedAt,
          isGreen,
          isBaseline: false,
        }),
      );

      const rows = attributed.map((a) =>
        this.toRequestRow(runId, a, volatileParams, redactionRules),
      );
      if (rows.length > 0) this.netRequests.createMany(rows);

      runIds.push(runId);
      requestCount += rows.length;
      if (isGreen) greenTests.add(test.testId);
    }

    // Fallback: HAR had traffic but the report yielded no tests (e.g. a bare
    // `playwright test` with steps disabled). Persist one anonymous run so
    // `xray show` still has something and capture isn't silently lost.
    const allEvents =
      perTest.length === 0 && harMap.byTest.size > 0
        ? sortByStart([
            ...events,
            ...[...harMap.byTest.values()].flat().flatMap((har) => parseHarFile(har)),
          ])
        : events;
    if (perTest.length === 0 && allEvents.length > 0) {
      const runId = ulid();
      const testId = testIdFor(path.basename(opts.harPath), '(unattributed)');
      this.netRuns.create(
        NetRunRow.parse({
          runId,
          workflowId: opts.workflowId,
          testId,
          browser: opts.browser,
          tier,
          captureLevel: opts.level,
          startedAt,
          isGreen: false,
          isBaseline: false,
        }),
      );
      const rows = allEvents.map((e) =>
        this.toRequestRow(
          runId,
          { event: e, stepId: null, attribution: 'background' as const },
          volatileParams,
          redactionRules,
        ),
      );
      if (rows.length > 0) this.netRequests.createMany(rows);
      runIds.push(runId);
      requestCount += rows.length;
    }

    // Tighten the contract: once a test has ≥2 green runs, learn its volatility
    // from the two most recent so future diffs suppress known value/presence
    // noise. Best-effort — a learning failure never blocks capture.
    for (const testId of greenTests) {
      try {
        this.volatilityLearner.learnForTest(testId, opts.browser, startedAt);
      } catch {
        /* volatility is an optimization, not a correctness requirement */
      }
    }

    this.deps.auditLogger.append({
      workflowId: opts.workflowId,
      phase: 'EXECUTION',
      skillId: null,
      event: 'xray.capture',
      payload: {
        runIds,
        requestCount,
        browser: opts.browser,
        tier,
        level: opts.level,
        // Which redaction applied (spec §5.4): the always-on defaults plus the
        // user's rules, recorded as a count and hash, never the paths' values.
        redaction: {
          defaults: true,
          rules: (opts.redact ?? []).length,
          rulesHash: createHash('sha256')
            .update(JSON.stringify([...(opts.redact ?? [])].sort()))
            .digest('hex'),
        },
      },
      actor: 'system',
    });

    return { runIds, requestCount };
  }

  /** Build a persisted net_requests row from an attributed event. */
  private toRequestRow(
    runId: string,
    a: AttributedRequest,
    volatileParams: readonly string[],
    redactionRules: readonly RedactionRule[],
  ): NetRequestRow {
    const e: XrayRequestEvent = a.event;
    // Secrets in query strings and fragments (`?access_token=…`) are redacted
    // before the URL is templated, hashed or stored (the redaction corpus).
    const url = redactUrl(e.url);

    // Normalize: GraphQL-aware identity + canonical body hashes (value-noise
    // removed) + shape signature. Redaction is applied INSIDE normalize, before
    // any hashing, so secrets never reach disk (spec §5.4).
    const norm = normalizeRequest({
      method: e.method,
      url,
      mime: e.mime,
      reqBody: e.reqBody,
      respBody: e.bodyStatus === 'stored' ? e.respBody : null,
      volatileParams,
      redactionRules,
    });

    // Store the CANONICAL (redacted) bytes content-addressed by their hash, so
    // identical canonical bodies dedupe across runs. The body ref IS the hash.
    let reqBodyRef: string | null = null;
    let respBodyRef: string | null = null;
    if (norm.reqCanonical !== null) reqBodyRef = this.netBodies.putBody(norm.reqCanonical);
    if (norm.respCanonical !== null) respBodyRef = this.netBodies.putBody(norm.respCanonical);

    return NetRequestRow.parse({
      id: ulid(),
      runId,
      stepId: a.stepId,
      attribution: a.attribution,
      targetType: 'page',
      method: e.method,
      urlRaw: url,
      urlTemplate: norm.urlTemplate,
      gqlOperation: norm.gqlOperation,
      identityKey: norm.identityKey,
      status: e.status,
      errorText: e.errorText !== null ? redactUrlsInText(e.errorText) : null,
      mime: e.mime,
      reqHash: norm.reqHash,
      respHash: norm.respHash,
      shapeHash: norm.shapeHash,
      reqBodyRef,
      respBodyRef,
      bodyStatus: e.bodyStatus,
      redirectsJson:
        e.redirects.length > 0
          ? JSON.stringify(e.redirects.map((r) => ({ ...r, url: redactUrl(r.url) })))
          : null,
      timingsJson: Object.keys(e.timings).length > 0 ? JSON.stringify(e.timings) : null,
      initiatorJson: e.initiator ? redactUrlsInText(JSON.stringify(e.initiator)) : null,
      wallStart: new Date(e.wallStart).toISOString(),
    });
  }
}

type HarMap = {
  /** testId → the HAR files of that test's final attempt. */
  byTest: Map<string, string[]>;
  /** HAR files recorded outside any test. */
  unmapped: string[];
};

/**
 * Read the wrapper's `{har, testId, retry}` NDJSON map. Only the highest retry
 * per test is kept, so a retried test is judged on the attempt the report
 * judged. A missing or unreadable map yields an empty map (time-based only).
 */
function readHarMap(mapPath: string | undefined): HarMap {
  const map: HarMap = { byTest: new Map(), unmapped: [] };
  if (mapPath === undefined || !existsSync(mapPath)) return map;
  const retryOf = new Map<string, number>();
  for (const line of readFileSync(mapPath, 'utf-8').split(/\r?\n/u)) {
    if (line.trim() === '') continue;
    let entry: { har?: unknown; testId?: unknown; retry?: unknown };
    try {
      entry = JSON.parse(line) as typeof entry;
    } catch {
      continue; // a torn line from a killed worker
    }
    if (typeof entry.har !== 'string') continue;
    const testId = typeof entry.testId === 'string' ? entry.testId : '';
    if (testId === '') {
      map.unmapped.push(entry.har);
      continue;
    }
    const retry = typeof entry.retry === 'number' ? entry.retry : 0;
    const seen = retryOf.get(testId);
    if (seen === undefined || retry > seen) {
      retryOf.set(testId, retry);
      map.byTest.set(testId, [entry.har]);
    } else if (retry === seen) {
      map.byTest.get(testId)!.push(entry.har);
    }
  }
  return map;
}

function sortByStart(events: XrayRequestEvent[]): XrayRequestEvent[] {
  return events.sort((a, b) => a.wallStart - b.wallStart);
}

/** Outer [earliest start, latest end] across a test's step windows; null if none. */
function windowEnvelope(
  windows: readonly { startWall: number; endWall: number }[],
): { start: number; end: number } | null {
  if (windows.length === 0) return null;
  let start = Infinity;
  let end = -Infinity;
  for (const w of windows) {
    if (w.startWall < start) start = w.startWall;
    if (w.endWall > end) end = w.endWall;
  }
  // Pad the envelope generously so trailing XHRs after the last action attach.
  return { start: start - 1000, end: end + 15_000 };
}
