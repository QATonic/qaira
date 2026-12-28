/**
 * Find the same-origin pages a generated suite may need to see (defect 17).
 *
 * write.web grounds its locators on captured pages; a scenario that ends on a
 * second page (a dashboard after login) can only be grounded if that page is
 * captured too. These helpers list candidate pages from a captured page's
 * HTML and from the DesignSpec's text. They are text scans, not a browser:
 * they never execute anything.
 */

/** Static assets are not pages worth grounding on. */
const ASSET =
  /\.(?:css|js|mjs|map|json|png|jpe?g|gif|svg|webp|ico|bmp|woff2?|ttf|otf|eot|pdf|zip|gz|mp4|webm|mp3|wav|txt|xml)$/iu;

const ATTRIBUTE_TARGETS = [
  /<a\b[^>]*?\bhref\s*=\s*(["'])(.*?)\1/giu,
  /<area\b[^>]*?\bhref\s*=\s*(["'])(.*?)\1/giu,
  /<form\b[^>]*?\baction\s*=\s*(["'])(.*?)\1/giu,
  // Single-page-app navigation on any element: Angular's routerLink (and its
  // dev-mode reflection) and the common data-href (OpenAI live run: an
  // Angular app's pages were never found). A bound array ("/item,1") is skipped.
  /<[a-z][\w-]*\b[^>]*?\b(?:routerlink|ng-reflect-router-link|data-href)\s*=\s*(["'])([^,"']*?)\1/giu,
];

/** `location.href = '…'`, `window.location = '…'`, `location.assign('…')`, `location.replace('…')`. */
const SCRIPT_TARGETS = [
  /\blocation(?:\.href)?\s*=\s*(["'`])([^"'`$]*?)\1/gu,
  /\blocation\.(?:assign|replace)\(\s*(["'`])([^"'`$]*?)\1/gu,
];

function normalize(candidate: string, base: URL): string | null {
  const raw = candidate.trim();
  if (raw === '' || raw.startsWith('#')) return null;
  let url: URL;
  try {
    url = new URL(raw, base);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.origin !== base.origin) return null;
  if (ASSET.test(url.pathname)) return null;
  url.hash = '';
  return url.href;
}

/**
 * Same-origin navigation targets on a captured page: links, image-map areas,
 * form actions, and `location` assignments in inline scripts. Relative URLs
 * resolve against `pageUrl`; fragments, other origins, non-HTTP schemes,
 * static assets and the page itself are dropped. Order: first appearance.
 *
 * @param html Captured page HTML.
 * @param pageUrl The page's URL.
 */
export function extractNavigationTargets(html: string, pageUrl: string): string[] {
  let base: URL;
  try {
    base = new URL(pageUrl);
  } catch {
    return [];
  }
  const self = (() => {
    const u = new URL(base.href);
    u.hash = '';
    return u.href;
  })();
  const found: Array<{ at: number; url: string }> = [];
  for (const pattern of [...ATTRIBUTE_TARGETS, ...SCRIPT_TARGETS]) {
    for (const m of html.matchAll(pattern)) {
      const url = normalize(m[2] ?? '', base);
      if (url !== null && url !== self) found.push({ at: m.index ?? 0, url });
    }
  }
  found.sort((a, b) => a.at - b.at);
  return [...new Set(found.map((f) => f.url))];
}

/**
 * Same-origin pages a DesignSpec (or any text) mentions: absolute URLs on the
 * base origin, root-relative paths (`/settings`), and bare `*.html` file names.
 *
 * @param text DesignSpec text (e.g. its JSON).
 * @param baseUrl The app base URL.
 */
export function extractPathHints(text: string, baseUrl: string): string[] {
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    return [];
  }
  const found: Array<{ at: number; url: string }> = [];
  const add = (candidate: string, at: number): void => {
    const url = normalize(candidate.replace(/[.,;:)\]]+$/u, ''), base);
    if (url !== null) found.push({ at, url });
  };
  for (const m of text.matchAll(/https?:\/\/[^\s"'`<>)]+/giu)) add(m[0], m.index ?? 0);
  // Root-relative paths not preceded by a word character, a slash or a URL scheme.
  for (const m of text.matchAll(/(?<![\w/:.])\/[A-Za-z0-9][\w\-./]*/gu)) add(m[0], m.index ?? 0);
  // Bare page file names such as `dashboard.html`.
  for (const m of text.matchAll(/(?<![\w/.-])[A-Za-z0-9][\w-]*\.html?\b/gu)) {
    add(`/${m[0]}`, m.index ?? 0);
  }
  found.sort((a, b) => a.at - b.at);
  return [...new Set(found.map((f) => f.url))];
}
