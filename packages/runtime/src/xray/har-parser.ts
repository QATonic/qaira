import { readFileSync, existsSync } from 'node:fs';
import {
  XrayError,
  XrayRequestEvent,
  type XrayRequestEvent as XrayRequestEventT,
} from '@qaira/shared';

// Parse a Playwright-written HAR (HAR 1.2 + Playwright `_`-prefixed extensions)
// into the runtime's normalized request events. Zero deps — HAR is plain JSON.
//
// We read the minimum we need for identity + diffing: method, url, status, mime,
// bodies (when embedded), redirect chains, timings, and a wall-clock start used
// for temporal step attribution.

interface HarTimings {
  dns?: number;
  connect?: number;
  ssl?: number;
  send?: number;
  wait?: number;
  receive?: number;
}

interface HarEntry {
  startedDateTime?: string;
  time?: number;
  request?: {
    method?: string;
    url?: string;
    postData?: { text?: string; mimeType?: string };
  };
  response?: {
    status?: number;
    redirectURL?: string;
    content?: { mimeType?: string; text?: string; encoding?: string };
    _failureText?: string;
  };
  timings?: HarTimings;
  _resourceType?: string;
  _failureText?: string;
  cache?: Record<string, unknown>;
}

interface HarFile {
  log?: { entries?: HarEntry[] };
}

function mimeOf(entry: HarEntry): string | null {
  const ct = entry.response?.content?.mimeType;
  if (!ct) return null;
  return ct.split(';')[0]!.trim() || null;
}

function bodyOf(entry: HarEntry): { text: string | null; status: 'stored' | 'skipped' } {
  const content = entry.response?.content;
  if (!content || typeof content.text !== 'string' || content.text.length === 0) {
    return { text: null, status: 'skipped' };
  }
  // Playwright embeds text content directly for text/json; base64 for binary.
  if (content.encoding === 'base64') {
    try {
      return { text: Buffer.from(content.text, 'base64').toString('utf-8'), status: 'stored' };
    } catch {
      return { text: null, status: 'skipped' };
    }
  }
  return { text: content.text, status: 'stored' };
}

function timingsOf(entry: HarEntry): Record<string, number> {
  const t = entry.timings ?? {};
  const out: Record<string, number> = {};
  if (typeof t.dns === 'number' && t.dns >= 0) out.dns = t.dns;
  if (typeof t.connect === 'number' && t.connect >= 0) out.connect = t.connect;
  if (typeof t.wait === 'number' && t.wait >= 0) out.ttfb = t.wait;
  if (typeof entry.time === 'number' && entry.time >= 0) out.total = entry.time;
  return out;
}

/** Parse a HAR file path into request events, sorted by wall-clock start. */
export function parseHarFile(harPath: string): XrayRequestEventT[] {
  if (!existsSync(harPath)) {
    // No HAR means the run produced no network (or recordHar didn't flush).
    // Treat as empty capture, not an error — the run itself still succeeded.
    return [];
  }
  let har: HarFile;
  try {
    har = JSON.parse(readFileSync(harPath, 'utf-8')) as HarFile;
  } catch (err) {
    throw new XrayError({
      code: 'qaira.xray.har_parse_failed',
      message: 'Failed to parse the Playwright HAR file produced by xray capture.',
      detail: `HAR at ${harPath} was not valid JSON.`,
      cause: err,
    });
  }

  const entries = har.log?.entries ?? [];
  const events: XrayRequestEventT[] = [];
  for (const entry of entries) {
    const url = entry.request?.url;
    if (typeof url !== 'string' || !/^https?:/i.test(url)) continue; // skip data:/blob:/ws:

    const wallStart =
      typeof entry.startedDateTime === 'string' ? Date.parse(entry.startedDateTime) : NaN;
    const mime = mimeOf(entry);
    const isTextual =
      mime !== null && /^(application\/json|application\/graphql|text\/)/i.test(mime);
    const body = isTextual ? bodyOf(entry) : { text: null, status: 'skipped' as const };
    const failure = entry.response?._failureText ?? entry._failureText ?? null;

    const event = XrayRequestEvent.parse({
      method: entry.request?.method ?? 'GET',
      url,
      initiator: null, // HAR carries no usable initiator stack
      status: typeof entry.response?.status === 'number' ? entry.response.status : null,
      errorText: failure,
      mime,
      fromServiceWorker: false,
      fromDiskCache: Boolean(entry.cache && Object.keys(entry.cache).length > 0),
      reqBody:
        typeof entry.request?.postData?.text === 'string' ? entry.request.postData.text : null,
      respBody: body.text,
      bodyStatus: body.status,
      redirects:
        typeof entry.response?.redirectURL === 'string' && entry.response.redirectURL.length > 0
          ? [{ url: entry.response.redirectURL, status: entry.response?.status ?? 0 }]
          : [],
      timings: timingsOf(entry),
      wallStart: Number.isFinite(wallStart) ? wallStart : 0,
    });
    events.push(event);
  }
  events.sort((a, b) => a.wallStart - b.wallStart);
  return events;
}
