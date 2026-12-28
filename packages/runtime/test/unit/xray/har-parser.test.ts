import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseHarFile } from '../../../src/xray/har-parser.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'qaira-har-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function writeHar(entries: unknown[]): string {
  const p = path.join(dir, 'net.har');
  writeFileSync(p, JSON.stringify({ log: { version: '1.2', entries } }), 'utf-8');
  return p;
}

describe('parseHarFile', () => {
  it('returns [] when the HAR file is absent (no network ≠ error)', () => {
    expect(parseHarFile(path.join(dir, 'missing.har'))).toEqual([]);
  });

  it('parses method/url/status/mime and a JSON response body', () => {
    const har = writeHar([
      {
        startedDateTime: '2026-06-14T10:00:00.000Z',
        time: 42,
        request: { method: 'GET', url: 'https://api.test/cart' },
        response: {
          status: 200,
          content: { mimeType: 'application/json', text: '{"items":[]}' },
        },
        timings: { wait: 30 },
      },
    ]);
    const [e] = parseHarFile(har);
    expect(e!.method).toBe('GET');
    expect(e!.url).toBe('https://api.test/cart');
    expect(e!.status).toBe(200);
    expect(e!.mime).toBe('application/json');
    expect(e!.respBody).toBe('{"items":[]}');
    expect(e!.bodyStatus).toBe('stored');
    expect(e!.timings).toMatchObject({ ttfb: 30, total: 42 });
    expect(e!.wallStart).toBe(Date.parse('2026-06-14T10:00:00.000Z'));
  });

  it('decodes base64-encoded body content', () => {
    const har = writeHar([
      {
        startedDateTime: '2026-06-14T10:00:00.000Z',
        request: { method: 'GET', url: 'https://api.test/x' },
        response: {
          status: 200,
          content: {
            mimeType: 'application/json',
            text: Buffer.from('{"a":1}').toString('base64'),
            encoding: 'base64',
          },
        },
      },
    ]);
    expect(parseHarFile(har)[0]!.respBody).toBe('{"a":1}');
  });

  it('does not store bodies for non-textual MIME types', () => {
    const har = writeHar([
      {
        startedDateTime: '2026-06-14T10:00:00.000Z',
        request: { method: 'GET', url: 'https://api.test/img.png' },
        response: { status: 200, content: { mimeType: 'image/png', text: 'xxxx' } },
      },
    ]);
    const [e] = parseHarFile(har);
    expect(e!.respBody).toBeNull();
    expect(e!.bodyStatus).toBe('skipped');
  });

  it('skips non-http(s) schemes (data:/blob:/ws:)', () => {
    const har = writeHar([
      {
        startedDateTime: '2026-06-14T10:00:00.000Z',
        request: { method: 'GET', url: 'data:text/plain,hi' },
        response: { status: 200 },
      },
      {
        startedDateTime: '2026-06-14T10:00:01.000Z',
        request: { method: 'GET', url: 'https://api.test/ok' },
        response: { status: 200 },
      },
    ]);
    const events = parseHarFile(har);
    expect(events).toHaveLength(1);
    expect(events[0]!.url).toBe('https://api.test/ok');
  });

  it('captures a failure entry as errorText', () => {
    const har = writeHar([
      {
        startedDateTime: '2026-06-14T10:00:00.000Z',
        request: { method: 'GET', url: 'https://api.test/down' },
        response: { status: 0, _failureText: 'net::ERR_CONNECTION_REFUSED' },
        _failureText: 'net::ERR_CONNECTION_REFUSED',
      },
    ]);
    expect(parseHarFile(har)[0]!.errorText).toBe('net::ERR_CONNECTION_REFUSED');
  });

  it('sorts events by wall-clock start', () => {
    const har = writeHar([
      {
        startedDateTime: '2026-06-14T10:00:02.000Z',
        request: { method: 'GET', url: 'https://api.test/b' },
        response: { status: 200 },
      },
      {
        startedDateTime: '2026-06-14T10:00:01.000Z',
        request: { method: 'GET', url: 'https://api.test/a' },
        response: { status: 200 },
      },
    ]);
    expect(parseHarFile(har).map((e) => e.url)).toEqual([
      'https://api.test/a',
      'https://api.test/b',
    ]);
  });

  it('throws XrayError on malformed JSON', () => {
    const p = path.join(dir, 'bad.har');
    writeFileSync(p, '{not json', 'utf-8');
    expect(() => parseHarFile(p)).toThrow(/Playwright HAR file/);
    try {
      parseHarFile(p);
    } catch (err) {
      expect((err as { code?: string }).code).toBe('qaira.xray.har_parse_failed');
    }
  });
});
