// Minimal URL templating + identity-key derivation for Phase 1.
//
// Phase 2's normalizer.ts supersedes this with learned volatility, GraphQL
// identity, and body canonicalization. For Phase 1 (`xray show`) we only need a
// stable-enough identity so requests group sensibly: template volatile path
// segments (ids/uuids/tokens) and sort+template query params.

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const OBJECTID_RE = /^[0-9a-f]{24}$/i;
const LONGHEX_RE = /^[0-9a-f]{16,}$/i;
const NUMERIC_RE = /^\d+$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]{22,}$/;

/** Default volatile query-param names reduced to key-presence only. */
export const DEFAULT_VOLATILE_PARAMS = [
  't',
  'ts',
  'timestamp',
  '_',
  'cb',
  'nonce',
  'state',
  'code',
];

function isVolatileParamName(name: string, extra: readonly string[]): boolean {
  const lower = name.toLowerCase();
  if (DEFAULT_VOLATILE_PARAMS.includes(lower)) return true;
  if (/^(session|token|sig)/.test(lower)) return true;
  return extra.some((p) => p.toLowerCase() === lower);
}

function templateSegment(seg: string): string {
  if (seg.length === 0) return seg;
  if (NUMERIC_RE.test(seg)) return '{id}';
  if (UUID_RE.test(seg) || ULID_RE.test(seg) || OBJECTID_RE.test(seg) || LONGHEX_RE.test(seg)) {
    return '{id}';
  }
  if (BASE64URL_RE.test(seg)) return '{token}';
  return seg;
}

export interface TemplatedUrl {
  host: string;
  urlTemplate: string;
}

/** Template a raw URL's path segments + query into a stable form. */
export function templateUrl(rawUrl: string, volatileParams: readonly string[] = []): TemplatedUrl {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return { host: '', urlTemplate: rawUrl };
  }
  const segs = u.pathname.split('/').map(templateSegment);
  const pathTemplate = segs.join('/');

  // Sort query keys; template values; reduce volatile params to key-presence.
  const params = [...u.searchParams.entries()].sort(([a], [b]) => a.localeCompare(b));
  const queryParts = params.map(([k, v]) =>
    isVolatileParamName(k, volatileParams) ? k : `${k}=${templateSegment(v)}`,
  );
  const query = queryParts.length > 0 ? `?${queryParts.join('&')}` : '';
  return { host: u.host, urlTemplate: `${pathTemplate}${query}` };
}

/** Identity key = method|host|urlTemplate|gqlOperation? (the diff grouping key). */
export function identityKey(
  method: string,
  host: string,
  urlTemplate: string,
  gqlOperation?: string | null,
): string {
  const base = `${method.toUpperCase()}|${host}|${urlTemplate}`;
  return gqlOperation ? `${base}|${gqlOperation}` : base;
}
