import {
  createHash,
  createPrivateKey,
  createPublicKey,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';

export type EvidenceSigningKeyInput = string | Buffer | KeyObject;

export interface EvidenceSigningKeyInfo {
  algorithm: 'ed25519';
  keyId: string;
  publicKeySha256: string;
}

function isKeyObject(value: EvidenceSigningKeyInput): value is KeyObject {
  return (
    typeof value === 'object' &&
    !Buffer.isBuffer(value) &&
    'type' in value &&
    typeof value.export === 'function'
  );
}

function parsePrivateKey(input: EvidenceSigningKeyInput): KeyObject {
  const key = isKeyObject(input) ? input : createPrivateKey(input);
  if (key.type !== 'private' || key.asymmetricKeyType !== 'ed25519') {
    throw new Error('evidence signing requires an Ed25519 private key');
  }
  return key;
}

function parsePublicKey(input: EvidenceSigningKeyInput): KeyObject {
  const key = isKeyObject(input) && input.type === 'public' ? input : createPublicKey(input);
  if (key.type !== 'public' || key.asymmetricKeyType !== 'ed25519') {
    throw new Error('evidence verification requires an Ed25519 public key');
  }
  return key;
}

function publicKeyDer(key: KeyObject): Buffer {
  return key.export({ format: 'der', type: 'spki' });
}

function publicKeySha256(key: KeyObject): string {
  return createHash('sha256').update(publicKeyDer(key)).digest('hex');
}

function keyInfoForPublicKey(publicKey: KeyObject, keyId?: string): EvidenceSigningKeyInfo {
  const fingerprint = publicKeySha256(publicKey);
  return {
    algorithm: 'ed25519',
    keyId: keyId ?? `ed25519:${fingerprint.slice(0, 16)}`,
    publicKeySha256: fingerprint,
  };
}

/**
 * Validates an Ed25519 key pair without exposing either key.
 *
 * @param privateKey Private key in PEM/DER form or as a KeyObject.
 * @param publicKey Trusted public key in PEM/DER form or as a KeyObject.
 * @param keyId Optional human-managed key identifier.
 * @returns Safe key metadata suitable for diagnostics and manifests.
 */
export function inspectEvidenceSigningKeyPair(
  privateKey: EvidenceSigningKeyInput,
  publicKey: EvidenceSigningKeyInput,
  keyId?: string,
): EvidenceSigningKeyInfo {
  const parsedPrivate = parsePrivateKey(privateKey);
  const parsedPublic = parsePublicKey(publicKey);
  const derivedPublic = createPublicKey(parsedPrivate);
  if (!publicKeyDer(derivedPublic).equals(publicKeyDer(parsedPublic))) {
    throw new Error('evidence signing public key does not match the configured private key');
  }
  return keyInfoForPublicKey(parsedPublic, keyId);
}

/** Returns safe metadata derived from an Ed25519 private key. */
export function inspectEvidenceSigningPrivateKey(
  privateKey: EvidenceSigningKeyInput,
  keyId?: string,
): EvidenceSigningKeyInfo {
  return keyInfoForPublicKey(createPublicKey(parsePrivateKey(privateKey)), keyId);
}

/** Signs the exact evidence-manifest bytes with Ed25519. */
export function signEvidenceManifest(
  manifestBytes: Uint8Array,
  privateKey: EvidenceSigningKeyInput,
  keyId?: string,
): { signature: Buffer; keyInfo: EvidenceSigningKeyInfo } {
  const parsedPrivate = parsePrivateKey(privateKey);
  const publicKey = createPublicKey(parsedPrivate);
  return {
    signature: sign(null, manifestBytes, parsedPrivate),
    keyInfo: keyInfoForPublicKey(publicKey, keyId),
  };
}

/** Verifies an Ed25519 signature over the exact evidence-manifest bytes. */
export function verifyEvidenceManifestSignature(
  manifestBytes: Uint8Array,
  signature: Uint8Array,
  publicKey: EvidenceSigningKeyInput,
): { valid: boolean; publicKeySha256: string } {
  const parsedPublic = parsePublicKey(publicKey);
  return {
    valid: verify(null, manifestBytes, parsedPublic, signature),
    publicKeySha256: publicKeySha256(parsedPublic),
  };
}
