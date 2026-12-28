/**
 * The page a navigation ended on, when it is not the page that was asked for —
 * typically a login redirect. `snapshot capture` and `a11y` recorded or
 * scanned the login page without saying so (live test). Query strings and a
 * trailing slash are ignored; null when the page is the one requested.
 */
export function redirectedTo(requested: string, final: string): string | null {
  const key = (u: string): string | null => {
    try {
      const url = new URL(u);
      return `${url.origin}${url.pathname.replace(/\/+$/u, '')}`;
    } catch {
      return null;
    }
  };
  const a = key(requested);
  const b = key(final);
  return a === null || b === null || a === b ? null : final;
}
