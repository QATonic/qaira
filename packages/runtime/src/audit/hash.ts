import { createHash } from 'node:crypto';

/**
 * SHA-256 of a UTF-8 string, hex-encoded (64 lowercase chars).
 * The single hash primitive used by the audit chain.
 */
export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf-8').digest('hex');
}
