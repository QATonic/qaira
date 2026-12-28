import { createHash } from 'node:crypto';
import { templateUrl, identityKey } from './identity.js';

// Normalizer — turn a raw request/response into a STABLE contract: canonical
// body hashes (value-noise removed), a shape signature (type-tree only), and a
// GraphQL-aware identity. This is where diff noise is won or lost (spec §5).
//
// Pure + deterministic. Redaction is applied BEFORE any hashing or storage so
// secrets never touch disk (§5.4). Phase 2 of v0.4.

// ── Typed value placeholders (§5.3) ───────────────────────────────────
// Values matching these volatile patterns are replaced with a typed token so
// two runs that differ only in a timestamp/uuid/jwt hash identically.

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/;
const EPOCH_MS_RE = /^\d{13}$/;
const EPOCH_S_RE = /^\d{10}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

/** Replace a volatile-looking string value with its typed placeholder, else null. */
function placeholderFor(value: string): string | null {
  if (ISO_DATE_RE.test(value)) return '<iso-date>';
  if (JWT_RE.test(value) && value.length > 30) return '<jwt>';
  if (UUID_RE.test(value)) return '<uuid>';
  if (ULID_RE.test(value)) return '<ulid>';
  if (EPOCH_MS_RE.test(value)) return '<epoch-ms>';
  if (EPOCH_S_RE.test(value)) return '<epoch-s>';
  return null;
}

function sha256Hex(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

// ── Redaction (§5.4) ──────────────────────────────────────────────────

/** A parsed JSONPath-lite: supports `$.a.b`, `$..field` (recursive), `$.a[*].b`. */
export interface RedactionRule {
  /** Recursive-descent field name (`$..creditCard` → `creditCard`), or null. */
  recursiveField: string | null;
  /** Dotted path segments for an anchored path (`$.a.b` → ['a','b']), or null. */
  path: string[] | null;
}

export function parseRedactionRules(jsonPaths: readonly string[]): RedactionRule[] {
  const rules: RedactionRule[] = [];
  for (const raw of jsonPaths) {
    const p = raw.trim();
    if (p.startsWith('$..')) {
      rules.push({ recursiveField: p.slice(3), path: null });
    } else if (p.startsWith('$.')) {
      // Drop array wildcards/indices; we redact by field name within the path.
      const segs = p
        .slice(2)
        .split('.')
        .map((s) => s.replace(/\[[^\]]*\]/g, ''))
        .filter((s) => s.length > 0);
      rules.push({ recursiveField: null, path: segs });
    }
  }
  return rules;
}

const REDACTED = '<redacted>';

// Field and parameter names that always hold secrets, whatever xray.redact
// says (the corpus showed passwords and tokens stored when no rule was set).
// Compared case-insensitively with `_` and `-` removed.
const SENSITIVE_NAMES = new Set([
  'password',
  'passwd',
  'pwd',
  'passphrase',
  'secret',
  'token',
  'auth',
  'authorization',
  'apikey',
  'apisecret',
  'clientsecret',
  'privatekey',
  'session',
  'sessionid',
  'cookie',
  'otp',
  'pin',
  'ssn',
  'creditcard',
  'cardnumber',
  'cvv',
  'cvc',
]);
const SENSITIVE_SUFFIXES = ['token', 'secret', 'password', 'apikey', 'privatekey', 'sessionid'];

/** Whether a field or parameter name holds a secret by convention. */
export function isSensitiveName(name: string): boolean {
  const key = name.toLowerCase().replace(/[_-]/gu, '');
  return SENSITIVE_NAMES.has(key) || SENSITIVE_SUFFIXES.some((s) => key.endsWith(s));
}

/**
 * Replace the values of sensitive query and fragment parameters in a URL
 * (`?access_token=…`, `#id_token=…`) with `<redacted>`. Other URLs are
 * returned unchanged.
 */
export function redactUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  let changed = false;
  // An OAuth `code` is a credential in a URL (it is an ordinary field in JSON).
  const sensitive = (key: string): boolean => isSensitiveName(key) || key.toLowerCase() === 'code';
  for (const key of [...parsed.searchParams.keys()]) {
    if (sensitive(key)) {
      parsed.searchParams.set(key, REDACTED);
      changed = true;
    }
  }
  if (parsed.hash.includes('=')) {
    const fragment = new URLSearchParams(parsed.hash.slice(1));
    for (const key of [...fragment.keys()]) {
      if (sensitive(key)) {
        fragment.set(key, REDACTED);
        changed = true;
      }
    }
    if (changed) parsed.hash = fragment.toString();
  }
  return changed ? parsed.toString() : url;
}

/** {@link redactUrl} applied to every URL inside free text (error messages). */
export function redactUrlsInText(text: string): string {
  return text.replace(/https?:\/\/[^\s"'<>]+/gu, (url) => redactUrl(url));
}

/**
 * Apply redaction to a parsed JSON value, returning a redacted clone: the
 * user's rules plus the always-on sensitive names (see isSensitiveName).
 */
export function redactJson(value: unknown, rules: readonly RedactionRule[]): unknown {
  const recursiveFields = new Set(
    rules.map((r) => r.recursiveField).filter((f): f is string => f !== null),
  );
  const anchored = rules.map((r) => r.path).filter((p): p is string[] => p !== null);

  function walk(node: unknown, trail: string[]): unknown {
    if (Array.isArray(node)) return node.map((v) => walk(v, trail));
    if (node !== null && typeof node === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        const here = [...trail, k];
        if (recursiveFields.has(k) || (isSensitiveName(k) && typeof v !== 'object')) {
          out[k] = REDACTED;
        } else if (anchored.some((p) => pathEquals(p, here))) {
          out[k] = REDACTED;
        } else {
          out[k] = walk(v, here);
        }
      }
      return out;
    }
    return node;
  }
  return walk(value, []);
}

function pathEquals(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((s, i) => s === b[i]);
}

// ── Header redaction (always-on denylist) ─────────────────────────────

export const DEFAULT_HEADER_DENYLIST = [
  'authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'proxy-authorization',
];

// ── JSON canonicalization + shape (§5.3) ──────────────────────────────

/** Recursively sort object keys + replace volatile leaf values with placeholders. */
function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalizeValue((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  if (typeof value === 'string') {
    const ph = placeholderFor(value);
    return ph ?? value;
  }
  return value; // number | boolean | null
}

/** The type-tree of a value: keys + types, no values (drives SCHEMA_CHANGED). */
function shapeOf(value: unknown): unknown {
  if (Array.isArray(value)) {
    // Represent an array by the shape of its first element (homogeneous assumption).
    return value.length > 0 ? ['array', shapeOf(value[0])] : ['array'];
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = shapeOf((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  if (value === null) return 'null';
  return typeof value; // 'string' | 'number' | 'boolean'
}

export interface CanonicalBody {
  /** sha256 of the canonical (value-stable) form — drives VALUE_CHANGED. */
  hash: string;
  /** sha256 of the type-tree — drives SCHEMA_CHANGED. */
  shapeHash: string;
  /**
   * The canonicalized + redacted body bytes to store (content-addressed), or
   * null when only the hash is kept (non-JSON, non-form text, spec §5.3).
   */
  canonical: Buffer | null;
  /** True when the body parsed as JSON; false → hashed as opaque text. */
  isJson: boolean;
}

/**
 * Canonicalize a textual body: JSON gets key-sorted + value-placeholdered +
 * redacted before hashing; non-JSON text is hashed opaquely (no shape). Returns
 * the hashes + the bytes to store. Secrets are redacted BEFORE hashing (§5.4).
 */
export function canonicalizeBody(
  body: string,
  mime: string | null,
  redactionRules: readonly RedactionRule[],
): CanonicalBody {
  const looksJson = (mime !== null && /json|graphql/i.test(mime)) || /^\s*[{[]/.test(body);
  if (looksJson) {
    try {
      const parsed = JSON.parse(body);
      const redacted = redactJson(parsed, redactionRules);
      const canonical = canonicalizeValue(redacted);
      const canonicalStr = JSON.stringify(canonical);
      return {
        hash: sha256Hex(canonicalStr),
        shapeHash: sha256Hex(JSON.stringify(shapeOf(redacted))),
        canonical: Buffer.from(canonicalStr, 'utf-8'),
        isJson: true,
      };
    } catch {
      /* fall through to opaque text */
    }
  }
  // A form body: redact sensitive and rule-named fields, then store it sorted.
  if (mime !== null && /x-www-form-urlencoded/i.test(mime)) {
    const ruleFields = new Set(
      redactionRules
        .map((r) => r.recursiveField ?? r.path?.at(-1) ?? null)
        .filter((f): f is string => f !== null),
    );
    const params = new URLSearchParams(body);
    const fields = [...params.entries()]
      .map(([k, v]): [string, string] => [
        k,
        isSensitiveName(k) || ruleFields.has(k) ? REDACTED : v,
      ])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const canonicalStr = new URLSearchParams(fields).toString();
    return {
      hash: sha256Hex(canonicalStr),
      shapeHash: sha256Hex(JSON.stringify(fields.map(([k]) => k))),
      canonical: Buffer.from(canonicalStr, 'utf-8'),
      isJson: false,
    };
  }
  // Other text (HTML, plain text): hash only, never stored — it can carry
  // tokens no rule can address (spec §5.3; the redaction corpus).
  return {
    hash: sha256Hex(body),
    shapeHash: sha256Hex('text'),
    canonical: null,
    isJson: false,
  };
}

// ── GraphQL detection + identity (§5.3) ───────────────────────────────

export interface GraphqlInfo {
  operationName: string;
  queryHash: string;
}

/**
 * Detect a GraphQL request from its URL + request body and return its identity
 * components. GraphQL collapses every operation onto `POST /graphql`, so the URL
 * is useless as identity — we key on `(operationName, queryHash)` instead.
 */
export function detectGraphql(url: string, reqBody: string | null): GraphqlInfo | null {
  const looksGraphqlUrl = /\/graphql\b/i.test(url);
  if (reqBody === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(reqBody);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  const obj = parsed as { query?: unknown; operationName?: unknown };
  if (typeof obj.query !== 'string') return null;
  if (!looksGraphqlUrl && !/\b(query|mutation|subscription)\b/.test(obj.query)) return null;

  const operationName =
    typeof obj.operationName === 'string' && obj.operationName.length > 0
      ? obj.operationName
      : (extractOpName(obj.query) ?? 'anonymous');
  // Hash the query text with whitespace collapsed so cosmetic formatting
  // doesn't change identity.
  const queryHash = sha256Hex(obj.query.replace(/\s+/g, ' ').trim()).slice(0, 16);
  return { operationName, queryHash };
}

function extractOpName(query: string): string | null {
  const m = query.match(/\b(?:query|mutation|subscription)\s+([A-Za-z_][A-Za-z0-9_]*)/);
  return m ? m[1]! : null;
}

// ── Top-level normalize (the one entry point capture-session calls) ───

export interface NormalizeInput {
  method: string;
  url: string;
  mime: string | null;
  reqBody: string | null;
  respBody: string | null;
  volatileParams: readonly string[];
  redactionRules: readonly RedactionRule[];
}

export interface NormalizedRequest {
  host: string;
  urlTemplate: string;
  identityKey: string;
  gqlOperation: string | null;
  reqHash: string | null;
  respHash: string | null;
  shapeHash: string | null;
  /** Canonical body bytes to content-address, by role. Null when no body. */
  reqCanonical: Buffer | null;
  respCanonical: Buffer | null;
}

/** Normalize one request: identity (URL or GraphQL) + canonical body hashes. */
export function normalizeRequest(input: NormalizeInput): NormalizedRequest {
  const { host, urlTemplate } = templateUrl(input.url, input.volatileParams);
  const gql = detectGraphql(input.url, input.reqBody);

  const idKey = gql
    ? identityKey(input.method, host, urlTemplate, `${gql.operationName}:${gql.queryHash}`)
    : identityKey(input.method, host, urlTemplate, null);

  const req =
    input.reqBody !== null && input.reqBody.length > 0
      ? canonicalizeBody(input.reqBody, input.mime, input.redactionRules)
      : null;
  const resp =
    input.respBody !== null && input.respBody.length > 0
      ? canonicalizeBody(input.respBody, input.mime, input.redactionRules)
      : null;

  return {
    host,
    urlTemplate,
    identityKey: idKey,
    gqlOperation: gql ? gql.operationName : null,
    reqHash: req ? req.hash : null,
    // shapeHash describes the response shape (what SCHEMA_CHANGED compares).
    respHash: resp ? resp.hash : null,
    shapeHash: resp ? resp.shapeHash : null,
    reqCanonical: req ? req.canonical : null,
    respCanonical: resp ? resp.canonical : null,
  };
}
