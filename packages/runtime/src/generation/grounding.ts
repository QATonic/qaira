/**
 * Capture every same-origin page a suite's scenarios reach, for write.web's
 * DOM grounding (defect 17).
 *
 * Grounding on the start page alone left any scenario that ends elsewhere (a
 * dashboard after login) with no real elements to target. This walks pages
 * breadth-first from the app base URL: DesignSpec-mentioned pages first, then
 * links, form actions and inline-script `location` targets found on each
 * captured page. It stays on the app origin and is bounded by a page limit
 * and a total time budget. It does not execute scenario setup steps (such as
 * logging in); a page that redirects elsewhere is reported as needing setup.
 */
import { extractNavigationTargets } from '@qaira/shared';

export type GroundingSnapshot = {
  url: string;
  html?: string;
  accessibilityTree?: unknown;
  title?: string;
  /** HTTP status of the page; 4xx/5xx pages are not grounded on. */
  status?: number;
};

/**
 * The start page always gets at least this long, however small the budget:
 * launching the browser alone can take several seconds (live test: the 15 s
 * default killed the very first capture).
 */
export const START_PAGE_MIN_MS = 30_000;

export type GroundingCapture = (opts: {
  url: string;
  cwd: string;
  timeoutMs?: number;
}) => Promise<GroundingSnapshot | null>;

export type GroundingPages = {
  /** Captured pages in capture order (the start page first). */
  pages: GroundingSnapshot[];
  /** Pages whose capture threw or returned nothing. */
  failed: Array<{ url: string; reason: string }>;
  /** Pages that landed somewhere else, e.g. a login screen (they need setup steps). */
  redirected: Array<{ url: string; to: string }>;
  /** Known pages left uncaptured when a bound was hit. */
  notCaptured: string[];
  /** Which bound ended the walk, if any. */
  stoppedBy?: 'page_limit' | 'time_budget';
};

function key(url: string): string {
  try {
    const u = new URL(url);
    u.hash = '';
    return u.href;
  } catch {
    return url;
  }
}

/**
 * Walk and capture the app's pages for grounding.
 *
 * @param opts.baseUrl Start page (`app.baseUrl`); also fixes the origin.
 * @param opts.hints Pages the DesignSpec mentions, captured before discovered links.
 * @param opts.capture Headless page capture (the healing path's `capturePageSnapshot`).
 * @param opts.maxPages Most pages to capture.
 * @param opts.budgetMs Total time for all captures.
 * @param opts.now Clock, for tests.
 */
export async function captureGroundingPages(opts: {
  baseUrl: string;
  hints: readonly string[];
  capture: GroundingCapture;
  cwd: string;
  maxPages: number;
  budgetMs: number;
  now?: () => number;
}): Promise<GroundingPages> {
  const now = opts.now ?? Date.now;
  const started = now();
  let origin: string;
  try {
    origin = new URL(opts.baseUrl).origin;
  } catch {
    return {
      pages: [],
      failed: [{ url: opts.baseUrl, reason: 'invalid base URL' }],
      redirected: [],
      notCaptured: [],
    };
  }
  const sameOrigin = (url: string): boolean => {
    try {
      return new URL(url).origin === origin;
    } catch {
      return false;
    }
  };

  const queue: string[] = [];
  const seen = new Set<string>();
  const enqueue = (url: string): void => {
    const k = key(url);
    if (!sameOrigin(k) || seen.has(k)) return;
    seen.add(k);
    queue.push(k);
  };
  enqueue(opts.baseUrl);
  for (const hint of opts.hints) enqueue(hint);

  const result: GroundingPages = { pages: [], failed: [], redirected: [], notCaptured: [] };
  const captured = new Set<string>();
  while (queue.length > 0) {
    if (result.pages.length >= opts.maxPages) {
      result.stoppedBy = 'page_limit';
      break;
    }
    const remaining = opts.budgetMs - (now() - started);
    if (remaining <= 0) {
      result.stoppedBy = 'time_budget';
      break;
    }
    const url = queue.shift()!;
    const first = result.pages.length === 0 && captured.size === 0;
    let snapshot: GroundingSnapshot | null;
    try {
      snapshot = await opts.capture({
        url,
        cwd: opts.cwd,
        timeoutMs: first ? Math.max(remaining, START_PAGE_MIN_MS) : remaining,
      });
    } catch (err) {
      result.failed.push({ url, reason: (err as Error).message });
      // The start page failing means the app isn't reachable: don't keep trying.
      if (result.pages.length === 0 && captured.size === 0) break;
      continue;
    }
    if (snapshot === null) {
      result.failed.push({ url, reason: 'capture returned no snapshot' });
      if (result.pages.length === 0 && captured.size === 0) break;
      continue;
    }
    // A guessed route that does not exist (404) is not a page to ground on
    // (live test: a 404 "/dashboard" became a scenario and a filed defect).
    if (typeof snapshot.status === 'number' && snapshot.status >= 400) {
      result.failed.push({ url, reason: `HTTP ${snapshot.status}` });
      if (first) break;
      continue;
    }
    const landed = key(snapshot.url);
    if (landed !== url) {
      result.redirected.push({ url, to: landed });
      seen.add(landed);
      if (captured.has(landed)) continue;
    }
    captured.add(landed);
    // The same page under a second URL ("/" and "/index.html") adds nothing
    // to ground on (OpenAI live run).
    if (snapshot.html !== undefined && result.pages.some((p) => p.html === snapshot.html)) {
      continue;
    }
    result.pages.push({ ...snapshot, url: landed });
    for (const target of extractNavigationTargets(snapshot.html ?? '', landed)) enqueue(target);
    // A redirected start page still counts as the start; its targets are queued above.
  }
  if (result.stoppedBy !== undefined) result.notCaptured = [...queue];
  return result;
}
