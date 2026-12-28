import { monotonicFactory } from 'ulid';

const ulidImpl = monotonicFactory();

/**
 * Generate a new ULID — 26-char Crockford-base32, time-ordered, sortable.
 *
 * Uses ulid's monotonic factory so that two IDs generated within the same
 * millisecond are still strictly increasing (the random suffix is incremented
 * rather than re-rolled). This is required for audit-log ordering: a workflow
 * may emit several events back-to-back, and `ORDER BY id` must equal call order.
 */
export function ulid(): string {
  return ulidImpl();
}
