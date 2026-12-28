/**
 * The xray redaction corpus (v0.6 exit item "complete Xray redaction test
 * corpus"). Each case is ingested exactly as a capture would be — HAR, step
 * sidecar and report — and then everything xray persists is scanned for the
 * case's secrets: none may appear. Target from the roadmap: secret leakage in
 * the redaction corpus = 0.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import { Storage } from '../../../src/storage/db.js';
import { WorkflowsRepository } from '../../../src/storage/repositories/workflows.js';
import { CaptureSession } from '../../../src/xray/capture-session.js';

type Case = {
  name: string;
  rules?: string[];
  request: { method: string; url: string; mime?: string; body?: string };
  response: { status?: number; mime: string; body: string; redirectURL?: string };
  step?: string;
  secrets: string[];
};

const here = path.dirname(fileURLToPath(import.meta.url));
const corpus = JSON.parse(
  readFileSync(path.join(here, '../../fixtures/xray/redaction-corpus.json'), 'utf-8'),
) as { cases: Case[] };

const T0 = Date.parse('2026-10-17T10:00:00.000Z');

let storage: Storage;
let dir: string;
let workflowId: string;
beforeEach(() => {
  storage = Storage.open(':memory:');
  dir = mkdtempSync(path.join(tmpdir(), 'qaira-redaction-'));
  workflowId = ulid();
  new WorkflowsRepository(storage.db).create({
    id: workflowId,
    command: 'run',
    args: {},
    state: 'running',
    mode: 'LITE',
    status: 'running',
    blockedReason: null,
    cost: { tokens: 0, usdCents: 0 },
    createdAt: '2026-10-17T10:00:00Z',
    updatedAt: '2026-10-17T10:00:00Z',
    finishedAt: null,
  });
});
afterEach(() => {
  storage.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Everything xray stored, as text: request rows, run rows, bodies, audit payloads. */
function storedText(): string {
  const parts: string[] = [];
  for (const table of ['net_requests', 'net_runs']) {
    for (const row of storage.db.prepare(`SELECT * FROM ${table}`).all()) {
      parts.push(JSON.stringify(row));
    }
  }
  for (const row of storage.db.prepare('SELECT compressed FROM net_bodies').all() as Array<{
    compressed: Uint8Array;
  }>) {
    parts.push(gunzipSync(Buffer.from(row.compressed)).toString('utf-8'));
  }
  for (const row of storage.db.prepare('SELECT payload_json FROM audit_log').all() as Array<{
    payload_json: string;
  }>) {
    parts.push(row.payload_json);
  }
  return parts.join('\n');
}

function ingest(c: Case): void {
  const harPath = path.join(dir, 'run.har');
  writeFileSync(
    harPath,
    JSON.stringify({
      log: {
        entries: [
          {
            startedDateTime: new Date(T0 + 1050).toISOString(),
            request: {
              method: c.request.method,
              url: c.request.url,
              ...(c.request.body !== undefined
                ? { postData: { mimeType: c.request.mime ?? 'text/plain', text: c.request.body } }
                : {}),
            },
            response: {
              status: c.response.status ?? 200,
              redirectURL: c.response.redirectURL ?? '',
              content: { mimeType: c.response.mime, text: c.response.body },
            },
          },
        ],
      },
    }),
  );
  const reportPath = path.join(dir, 'results.json');
  writeFileSync(
    reportPath,
    JSON.stringify({
      suites: [
        {
          file: 'shop.spec.ts',
          specs: [
            {
              title: 'case',
              file: 'shop.spec.ts',
              tests: [{ results: [{ status: 'passed' }] }],
            },
          ],
        },
      ],
    }),
  );
  const stepsPath = path.join(dir, 'run.steps.ndjson');
  writeFileSync(
    stepsPath,
    JSON.stringify({
      testId: 'shop.spec.ts::case',
      title: c.step ?? "Click getByRole('button', { name: 'Go' })",
      category: 'pw:api',
      startWall: T0 + 1000,
      endWall: T0 + 1200,
    }) + '\n',
  );
  new CaptureSession({ db: storage.db, auditLogger: new AuditLogger(storage.db) }).ingest({
    workflowId,
    harPath,
    reportPath,
    stepsPath,
    browser: 'chromium',
    level: 'full',
    redact: c.rules ?? [],
  });
}

describe('xray redaction corpus', () => {
  it.each(corpus.cases.map((c) => [c.name, c] as const))('%s: no secret is stored', (_name, c) => {
    ingest(c);
    const text = storedText();
    expect(text.length).toBeGreaterThan(0);
    const leaked = c.secrets.filter((s) => text.includes(s));
    expect(leaked).toEqual([]);
  });

  it('records which redaction rules were applied, as a hash', () => {
    ingest(corpus.cases.find((c) => c.rules !== undefined)!);
    const capture = storage.db
      .prepare("SELECT payload_json AS p FROM audit_log WHERE event = 'xray.capture'")
      .get() as { p: string };
    expect(JSON.parse(capture.p)).toMatchObject({
      redaction: { defaults: true, rules: 2, rulesHash: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
  });
});
