/**
 * Rewrite absolute URLs on the app's origin into relative paths (defect 16).
 *
 * Generated tests captured against one environment (e.g. http://127.0.0.1:8765)
 * must run on any other: Playwright's `baseURL` supplies the origin, so
 * `page.goto('http://127.0.0.1:8765/index.html')` becomes `page.goto('/index.html')`.
 * `goto`, `toHaveURL` and `waitForURL` all resolve relative URLs against it.
 *
 * Only string and template literals that START with the origin are touched,
 * and only when the origin is followed by `/`, `?`, `#` or the closing quote,
 * so look-alike hosts (`…:87650`, `…:8765.evil.test`) are left alone. A literal
 * on the same line after `baseURL:` is never rewritten: that is where the
 * origin legitimately belongs.
 *
 * @param contents Generated source text.
 * @param baseUrl The app base URL (`app.baseUrl`); only its origin is used.
 * @returns The rewritten text and how many literals were rewritten.
 */
export function relativizeBaseUrl(
  contents: string,
  baseUrl: string,
): { contents: string; count: number } {
  let origin: string;
  try {
    origin = new URL(baseUrl).origin;
  } catch {
    return { contents, count: 0 };
  }
  if (origin === 'null') return { contents, count: 0 };
  const escaped = origin.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const pattern = new RegExp(`(?<!baseURL\\s*:[^,}\\n]*)(['"\`])${escaped}(?=([/?#]|\\1))`, 'giu');
  let count = 0;
  const rewritten = contents.replace(pattern, (_match, quote: string, next: string) => {
    count += 1;
    // The bare origin becomes the root path.
    return next === quote ? `${quote}/` : quote;
  });
  return { contents: rewritten, count };
}
