/**
 * Deterministic JSON serialization for hash inputs.
 *
 * Object keys are sorted recursively (alphabetical, byte-wise). Arrays preserve
 * order. No extraneous whitespace. Per QAIRA_Architecture.md §7.3 the hash is
 * computed over `canonicalize(entry minus hash)` plus `prev_hash`, so two
 * conceptually-equal entries with different key insertion order MUST produce
 * the same canonical string.
 *
 * This is the single source of truth for canonical form. The audit logger,
 * the verifier, and any external evidence-package script must all use this
 * same function — diverging would break the chain across tools.
 */
export function canonicalize(value: unknown): string {
  return JSON.stringify(sortedDeep(value));
}

function sortedDeep(value: unknown): unknown {
  if (value === null) return null;
  if (Array.isArray(value)) {
    return value.map((item) => sortedDeep(item));
  }
  if (typeof value === 'object') {
    const sortedKeys = Object.keys(value as Record<string, unknown>).sort();
    const out: Record<string, unknown> = {};
    for (const k of sortedKeys) {
      out[k] = sortedDeep((value as Record<string, unknown>)[k]);
    }
    return out;
  }
  // primitives (string, number, boolean) and undefined pass through.
  // Note: JSON.stringify drops `undefined` values inside objects/arrays — same
  // behavior as the standard, intentional.
  return value;
}
