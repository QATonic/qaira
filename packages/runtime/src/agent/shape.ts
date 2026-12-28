/**
 * Result shaping for agent tools (design §5.1, §8): keep what the model reads
 * within budget, free of secrets, and with app content fenced as data.
 */
import { untrusted } from '@qaira/shared';
import { redactUrlsInText } from '../xray/normalizer.js';

/** Default most characters of one tool result the model receives. */
export const DEFAULT_RESULT_CHARS = 20_000;

/**
 * Cut `text` to `max` characters, keeping the start and the end (where errors
 * and summaries usually are) and saying how much was left out.
 */
export function truncateForModel(text: string, max = DEFAULT_RESULT_CHARS): string {
  if (text.length <= max) return text;
  const marker = (omitted: number): string => `\n… [${omitted} characters omitted] …\n`;
  const keep = max - marker(text.length).length;
  if (keep <= 0) return text.slice(0, max);
  const head = Math.ceil(keep * 0.7);
  const tail = keep - head;
  return text.slice(0, head) + marker(text.length - keep) + text.slice(text.length - tail);
}

// Token shapes that must never reach the model or the audit log in clear.
const SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/gu, // OpenAI / Anthropic / Stripe-style keys
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/gu, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}/gu,
  /\bglpat-[A-Za-z0-9_-]{16,}/gu, // GitLab
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/gu, // Slack
  /\bAKIA[0-9A-Z]{16}\b/gu, // AWS access key id
  /\bAIza[0-9A-Za-z_-]{30,}/gu, // Google API key
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu, // JWT
];

// A key such as "password", "access_token" or "x-api-key" (optionally with a
// prefix like "csrf_" or "db-") followed by a quoted string value.
const SECRET_JSON_FIELD =
  /(["']?\b(?:[a-z0-9]+[_-])*(?:authorization|cookie|api[_-]?key|token|secret|password|passwd|session(?:[_-]?id)?|sid)["']?)(\s*:\s*)(["'])(?:\\.|(?!\3).)*\3/giu;

/**
 * Replace secrets in free text: known token shapes, `Authorization`,
 * `Cookie` and `Set-Cookie` header values, and secret-looking URL query
 * values (via the xray URL redaction rules).
 */
export function redactSecretsInText(text: string): string {
  let out = text.replace(
    /\b(authorization|proxy-authorization|cookie|set-cookie|x-api-key)(\s*[:=]\s*)([^\r\n]+)/giu,
    (_m, name: string, sep: string) => `${name}${sep}<redacted>`,
  );
  // The same in JSON (and JS object literals): request headers the model
  // sends, login responses, storage state.
  out = out.replace(SECRET_JSON_FIELD, (_m, key: string, sep: string, quote: string) => {
    return `${key}${sep}${quote}<redacted>${quote}`;
  });
  for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, '<redacted>');
  return redactUrlsInText(out);
}

/**
 * Fence content that came from the app under test (page HTML, response
 * bodies, error output) so the model treats it as data, after redacting it.
 *
 * @param source What the content is, e.g. `page-html`, `http-response`.
 */
export function fenceAppContent(source: string, content: string, max?: number): string {
  return untrusted(source, truncateForModel(redactSecretsInText(content), max));
}
