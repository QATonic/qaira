import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ulid } from '@qaira/shared';
import { Storage } from '../../../src/storage/db.js';
import { WorkflowsRepository } from '../../../src/storage/repositories/workflows.js';
import { NetRunsRepository } from '../../../src/storage/repositories/net-runs.js';
import { NetRequestsRepository } from '../../../src/storage/repositories/net-requests.js';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import { CaptureSession } from '../../../src/xray/capture-session.js';

let s: Storage;
let dir: string;
let workflowId: string;

beforeEach(() => {
  s = Storage.open(':memory:');
  dir = mkdtempSync(path.join(tmpdir(), 'qaira-cap-'));
  workflowId = ulid();
  new WorkflowsRepository(s.db).create({
    id: workflowId,
    command: 'run',
    args: {},
    state: 'running',
    mode: 'LITE',
    status: 'running',
    blockedReason: null,
    cost: { tokens: 0, usdCents: 0 },
    createdAt: '2026-06-14T00:00:00Z',
    updatedAt: '2026-06-14T00:00:00Z',
    finishedAt: null,
  });
});
afterEach(() => {
  s.close();
  rmSync(dir, { recursive: true, force: true });
});

function writeHar(entries: unknown[]): string {
  const p = path.join(dir, 'run.har');
  writeFileSync(p, JSON.stringify({ log: { entries } }), 'utf-8');
  return p;
}

function writeReport(report: unknown): string {
  const p = path.join(dir, 'results.json');
  writeFileSync(p, JSON.stringify(report), 'utf-8');
  return p;
}

const T0 = Date.parse('2026-06-14T10:00:00.000Z');
const iso = (ms: number): string => new Date(ms).toISOString();

describe('CaptureSession.ingest', () => {
  it('attributes a HAR request to the step whose window contains it, and persists rows', () => {
    // One test, one click step at T0+1000..+1100; the request lands at +1050.
    const harPath = writeHar([
      {
        startedDateTime: iso(T0 + 1050),
        request: { method: 'POST', url: 'https://api.test/cart/add' },
        response: { status: 200, content: { mimeType: 'application/json', text: '{"ok":true}' } },
      },
    ]);
    const reportPath = writeReport({
      suites: [
        {
          file: 'cart.spec.ts',
          specs: [
            {
              title: 'adds item',
              file: 'cart.spec.ts',
              tests: [
                {
                  results: [
                    {
                      status: 'passed',
                      steps: [
                        {
                          category: 'pw:api',
                          title: 'click add-to-cart',
                          startTime: iso(T0 + 1000),
                          duration: 100,
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });

    const session = new CaptureSession({ db: s.db, auditLogger: new AuditLogger(s.db) });
    const result = session.ingest({
      workflowId,
      harPath,
      reportPath,
      browser: 'chromium',
      level: 'summary',
    });

    expect(result.runIds).toHaveLength(1);
    expect(result.requestCount).toBe(1);

    const run = new NetRunsRepository(s.db).findById(result.runIds[0]!)!;
    expect(run.testId).toBe('cart.spec.ts::adds item');
    expect(run.isGreen).toBe(true);
    expect(run.tier).toBe('A');

    const [req] = new NetRequestsRepository(s.db).listByRun(run.runId);
    expect(req!.method).toBe('POST');
    expect(req!.identityKey).toBe('POST|api.test|/cart/add');
    expect(req!.attribution).toBe('temporal');
    // A readable step label, not an opaque id (OpenAI live run).
    expect(req!.stepId).toBe('01 click add-to-cart');
    expect(req!.respBodyRef).not.toBeNull(); // body stored + content-addressed
  });

  it('marks requests outside any step window as background', () => {
    const harPath = writeHar([
      {
        startedDateTime: iso(T0 + 50_000), // way after the only step
        request: { method: 'GET', url: 'https://analytics.test/beacon' },
        response: { status: 204 },
      },
    ]);
    const reportPath = writeReport({
      suites: [
        {
          file: 'a.spec.ts',
          specs: [
            {
              title: 't',
              file: 'a.spec.ts',
              tests: [
                {
                  results: [
                    {
                      status: 'passed',
                      steps: [
                        { category: 'pw:api', title: 'goto', startTime: iso(T0), duration: 100 },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    const session = new CaptureSession({ db: s.db, auditLogger: new AuditLogger(s.db) });
    const result = session.ingest({
      workflowId,
      harPath,
      reportPath,
      browser: 'chromium',
      level: 'summary',
    });
    // 50s out is past the +15s envelope → dropped from this single-test run.
    const reqs = new NetRequestsRepository(s.db).listByRun(result.runIds[0]!);
    expect(reqs).toHaveLength(0);
  });

  it('appends an xray.capture audit event', () => {
    const harPath = writeHar([]);
    const reportPath = writeReport({ suites: [] });
    const logger = new AuditLogger(s.db);
    new CaptureSession({ db: s.db, auditLogger: logger }).ingest({
      workflowId,
      harPath,
      reportPath,
      browser: 'chromium',
      level: 'summary',
    });
    const events = s.db
      .prepare('SELECT event FROM audit_log WHERE workflow_id = ?')
      .all(workflowId) as Array<{ event: string }>;
    expect(events.some((e) => e.event === 'xray.capture')).toBe(true);
  });

  it('falls back to one unattributed run when the report has no tests but HAR has traffic', () => {
    const harPath = writeHar([
      {
        startedDateTime: iso(T0),
        request: { method: 'GET', url: 'https://api.test/x' },
        response: { status: 200 },
      },
    ]);
    const reportPath = writeReport({ suites: [] });
    const session = new CaptureSession({ db: s.db, auditLogger: new AuditLogger(s.db) });
    const result = session.ingest({
      workflowId,
      harPath,
      reportPath,
      browser: 'webkit',
      level: 'summary',
    });
    expect(result.requestCount).toBe(1);
    const run = new NetRunsRepository(s.db).findById(result.runIds[0]!)!;
    expect(run.tier).toBe('B'); // webkit → Tier B
    const [req] = new NetRequestsRepository(s.db).listByRun(run.runId);
    expect(req!.attribution).toBe('background');
  });

  it('redacts a secret before storage — the cleartext never reaches net_bodies (rule #10/§5.4)', () => {
    const harPath = writeHar([
      {
        startedDateTime: iso(T0),
        request: {
          method: 'POST',
          url: 'https://api.test/login',
          postData: { text: '{"user":"a","password":"hunter2"}', mimeType: 'application/json' },
        },
        response: {
          status: 200,
          content: { mimeType: 'application/json', text: '{"token":"secret-jwt"}' },
        },
      },
    ]);
    const reportPath = writeReport({ suites: [] });
    new CaptureSession({ db: s.db, auditLogger: new AuditLogger(s.db) }).ingest({
      workflowId,
      harPath,
      reportPath,
      browser: 'chromium',
      level: 'summary',
      redact: ['$.password'],
    });
    // Every stored body BLOB must be free of the cleartext secret.
    const bodies = s.db.prepare('SELECT compressed FROM net_bodies').all() as Array<{
      compressed: Uint8Array;
    }>;
    for (const b of bodies) {
      const text = gunzipSync(Buffer.from(b.compressed)).toString('utf-8');
      expect(text).not.toContain('hunter2');
    }
  });
});

describe('CaptureSession.ingest — per-test HARs (live finding O2)', () => {
  function writeNamedHar(name: string, entries: unknown[]): string {
    const p = path.join(dir, name);
    writeFileSync(p, JSON.stringify({ log: { entries } }), 'utf-8');
    return p;
  }
  const req = (ms: number, url: string): unknown => ({
    startedDateTime: iso(ms),
    request: { method: 'GET', url },
    response: { status: 200, content: { mimeType: 'application/json', text: '{}' } },
  });
  const spec = (title: string, startMs: number): unknown => ({
    title,
    file: 'shop.spec.ts',
    tests: [
      {
        results: [
          {
            status: 'passed',
            steps: [{ category: 'pw:api', title: 'goto', startTime: iso(startMs), duration: 100 }],
          },
        ],
      },
    ],
  });

  it('keeps every test’s traffic and never bleeds the next test’s requests into the previous one', () => {
    // Test A runs at T0, test B 3 s later — inside A's old 15 s envelope pad.
    const harA = writeNamedHar('a.har', [req(T0 + 50, 'https://api.test/a')]);
    const harB = writeNamedHar('b.har', [req(T0 + 3050, 'https://api.test/b')]);
    const harMapPath = path.join(dir, 'hars.ndjson');
    writeFileSync(
      harMapPath,
      [
        JSON.stringify({ har: harA, testId: 'shop.spec.ts::a', retry: 0 }),
        JSON.stringify({ har: harB, testId: 'shop.spec.ts::b', retry: 0 }),
      ].join('\n') + '\n',
      'utf-8',
    );
    const reportPath = writeReport({
      suites: [{ file: 'shop.spec.ts', specs: [spec('a', T0), spec('b', T0 + 3000)] }],
    });

    const session = new CaptureSession({ db: s.db, auditLogger: new AuditLogger(s.db) });
    const result = session.ingest({
      workflowId,
      harPath: path.join(dir, 'missing.har'),
      harMapPath,
      reportPath,
      browser: 'chromium',
      level: 'summary',
    });

    expect(result.runIds).toHaveLength(2);
    const runs = new NetRunsRepository(s.db);
    const reqs = new NetRequestsRepository(s.db);
    const urlsFor = (testId: string): string[] => {
      const runId = result.runIds.find((id) => runs.findById(id)!.testId === testId)!;
      return reqs.listByRun(runId).map((r) => r.urlRaw);
    };
    expect(urlsFor('shop.spec.ts::a')).toEqual(['https://api.test/a']);
    expect(urlsFor('shop.spec.ts::b')).toEqual(['https://api.test/b']);
  });

  it('uses only the last retry’s HARs for a retried test', () => {
    const first = writeNamedHar('r0.har', [req(T0 + 50, 'https://api.test/attempt-0')]);
    const second = writeNamedHar('r1.har', [req(T0 + 5050, 'https://api.test/attempt-1')]);
    const harMapPath = path.join(dir, 'hars.ndjson');
    writeFileSync(
      harMapPath,
      [
        JSON.stringify({ har: first, testId: 'shop.spec.ts::a', retry: 0 }),
        JSON.stringify({ har: second, testId: 'shop.spec.ts::a', retry: 1 }),
      ].join('\n') + '\n',
      'utf-8',
    );
    const reportPath = writeReport({
      suites: [{ file: 'shop.spec.ts', specs: [spec('a', T0 + 5000)] }],
    });
    const session = new CaptureSession({ db: s.db, auditLogger: new AuditLogger(s.db) });
    const result = session.ingest({
      workflowId,
      harPath: path.join(dir, 'missing.har'),
      harMapPath,
      reportPath,
      browser: 'chromium',
      level: 'summary',
    });
    const urls = new NetRequestsRepository(s.db).listByRun(result.runIds[0]!).map((r) => r.urlRaw);
    expect(urls).toEqual(['https://api.test/attempt-1']);
  });
});
