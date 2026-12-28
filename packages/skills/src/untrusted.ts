// The untrusted-content fence lives in @qaira/shared so the runtime's agent
// tools can fence app content too (the runtime must not depend on skills).
export { UNTRUSTED_RULE, untrusted, withUntrustedRule } from '@qaira/shared';
