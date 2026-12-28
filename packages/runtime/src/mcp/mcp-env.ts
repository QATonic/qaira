/**
 * Environment handling for MCP stdio subprocesses.
 *
 * Two security properties (CLAUDE.md hard rules #3 and #5):
 *
 *  1. No plaintext secrets on disk. Users pass secret env values as
 *     REFERENCES — `--env GITHUB_TOKEN=$GITHUB_TOKEN` — and only the
 *     reference string is persisted. The actual value is resolved from
 *     `process.env` at connect time. `looksLikeSecret()` lets the CLI
 *     refuse a literal token before it ever hits SQLite.
 *
 *  2. No env leak. The MCP subprocess receives a MINIMAL base env (the
 *     handful of vars a process needs to run) plus the server's resolved
 *     `env` — NOT the parent's entire environment (which would hand every
 *     MCP server `ANTHROPIC_API_KEY`, cloud creds, etc.).
 */

/**
 * Env var names that are safe (and often necessary) to inherit so a
 * subprocess can actually launch and resolve its own binary. Everything
 * else from the parent env is withheld.
 */
const SAFE_BASE_ENV_KEYS = [
  'PATH',
  'Path', // Windows casing
  'PATHEXT',
  'HOME',
  'USERPROFILE',
  'TEMP',
  'TMP',
  'TMPDIR',
  'SystemRoot',
  'windir',
  'COMSPEC',
  'LANG',
  'LC_ALL',
  'TZ',
  'NODE_PATH',
] as const;

/**
 * A reference is `$NAME` or `${NAME}` (NAME = letters/digits/underscore,
 * not starting with a digit). Anything else is treated as a literal.
 */
const ENV_REF_RE = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/;

/** True if `value` is an env-var reference like `$TOKEN` / `${TOKEN}`. */
export function isEnvReference(value: string): boolean {
  return ENV_REF_RE.test(value.trim());
}

/**
 * Heuristic: does `value` look like a literal secret a user should NOT be
 * persisting in plaintext? Catches well-known token prefixes plus generic
 * long, high-entropy strings. Conservative — references ($VAR) and short
 * plain values (flags, paths, "true") are never flagged.
 */
export function looksLikeSecret(value: string): boolean {
  const v = value.trim();
  if (v.length === 0 || isEnvReference(v)) return false;
  // Well-known token shapes.
  if (/^(ghp|gho|ghu|ghs|ghr|github_pat)_/.test(v)) return true; // GitHub
  if (/^sk-/.test(v)) return true; // OpenAI / Anthropic
  if (/^glpat-/.test(v)) return true; // GitLab PAT
  if (/^xox[baprs]-/.test(v)) return true; // Slack
  if (/^AKIA[0-9A-Z]{16}$/.test(v)) return true; // AWS access key id
  if (/^(ya29|AIza)/.test(v)) return true; // Google
  // Generic: long, no spaces, mixed character classes → likely a secret.
  if (v.length >= 24 && !/\s/.test(v) && /[A-Za-z]/.test(v) && /[0-9]/.test(v)) return true;
  return false;
}

export interface ResolveEnvResult {
  /** Fully resolved env values (references replaced with process.env). */
  resolved: Record<string, string>;
  /** Reference keys whose target var was missing in process.env. */
  missing: string[];
}

/**
 * Resolve a server's stored `env` map. Reference values (`$VAR`) are
 * looked up in `parentEnv` (default process.env); literal values pass
 * through unchanged. A reference whose target is unset is dropped and its
 * key reported in `missing` so the caller can warn.
 */
export function resolveEnvReferences(
  env: Record<string, string>,
  parentEnv: NodeJS.ProcessEnv = process.env,
): ResolveEnvResult {
  const resolved: Record<string, string> = {};
  const missing: string[] = [];
  for (const [key, raw] of Object.entries(env)) {
    const m = ENV_REF_RE.exec(raw.trim());
    if (m === null) {
      resolved[key] = raw; // literal
      continue;
    }
    const target = m[1]!;
    const val = parentEnv[target];
    if (typeof val === 'string' && val.length > 0) {
      resolved[key] = val;
    } else {
      missing.push(key);
    }
  }
  return { resolved, missing };
}

/**
 * Build the env handed to an MCP stdio subprocess: a minimal safe base
 * from `parentEnv` plus the server's already-resolved `env`. The server's
 * values win on conflict. Crucially this does NOT spread the entire
 * parent env, so secrets like ANTHROPIC_API_KEY never leak to the child.
 */
export function buildSubprocessEnv(
  resolvedEnv: Record<string, string>,
  parentEnv: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const base: Record<string, string> = {};
  for (const key of SAFE_BASE_ENV_KEYS) {
    const v = parentEnv[key];
    if (typeof v === 'string') base[key] = v;
  }
  return { ...base, ...resolvedEnv };
}

/** An env key whose value is a credential by name (token, secret, password, API key…). */
export function isSecretEnvKey(key: string): boolean {
  return /(token|secret|passw(or)?d|api_?key|private_?key|credential|auth)/i.test(key);
}

/**
 * Keys holding a literal secret: a value that looks like one, or any literal
 * (non-reference) value under a secret-looking key. Live test: a
 * `SECRET_TOKEN=supersecret123` value was stored in plaintext.
 */
export function literalSecretKeys(env: Readonly<Record<string, string>>): string[] {
  return Object.entries(env)
    .filter(
      ([k, v]) =>
        looksLikeSecret(v) || (isSecretEnvKey(k) && v.trim().length > 0 && !isEnvReference(v)),
    )
    .map(([k]) => k);
}

/** `env` with every literal secret replaced by `<redacted>`, for display. */
export function redactLiteralSecrets(
  env: Readonly<Record<string, string>>,
): Record<string, string> {
  const secret = new Set(literalSecretKeys(env));
  return Object.fromEntries(
    Object.entries(env).map(([k, v]) => [k, secret.has(k) ? '<redacted>' : v]),
  );
}
