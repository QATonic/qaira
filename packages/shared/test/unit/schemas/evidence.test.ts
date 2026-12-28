import { describe, expect, it } from 'vitest';
import {
  EVIDENCE_BUNDLE_SCHEMA_VERSION,
  EvidenceBundleManifest,
} from '../../../src/schemas/evidence.js';

function validManifest() {
  return {
    schemaVersion: EVIDENCE_BUNDLE_SCHEMA_VERSION,
    bundleId: '01BUNDLE',
    createdAt: '2026-08-23T00:00:00.000Z',
    workflowId: '01WORKFLOW',
    workflowPath: 'workflow.json',
    audit: {
      path: 'audit.jsonl',
      entryCount: 0,
      firstEntryHash: null,
      lastEntryHash: null,
    },
    artifacts: [],
    files: [
      { path: 'workflow.json', kind: 'workflow', sha256: 'a'.repeat(64), sizeBytes: 2 },
      { path: 'audit.jsonl', kind: 'audit', sha256: 'b'.repeat(64), sizeBytes: 0 },
    ],
  };
}

describe('EvidenceBundleManifest', () => {
  it('accepts a v1 manifest', () => {
    expect(EvidenceBundleManifest.parse(validManifest()).schemaVersion).toBe('1.1.0');
  });

  it('accepts detached Ed25519 signature metadata', () => {
    const manifest = EvidenceBundleManifest.parse({
      ...validManifest(),
      signature: {
        algorithm: 'ed25519',
        keyId: 'release-2026',
        publicKeySha256: 'c'.repeat(64),
        path: 'manifest.sig',
      },
    });
    expect(manifest.signature?.keyId).toBe('release-2026');
  });

  it('rejects unsupported signature algorithms and unsafe signature paths', () => {
    expect(() =>
      EvidenceBundleManifest.parse({
        ...validManifest(),
        signature: {
          algorithm: 'rsa',
          keyId: 'release-2026',
          publicKeySha256: 'c'.repeat(64),
          path: 'manifest.sig',
        },
      }),
    ).toThrow();
    expect(() =>
      EvidenceBundleManifest.parse({
        ...validManifest(),
        signature: {
          algorithm: 'ed25519',
          keyId: 'release-2026',
          publicKeySha256: 'c'.repeat(64),
          path: '../manifest.sig',
        },
      }),
    ).toThrow();
  });

  it('rejects unknown versions and malformed digests', () => {
    expect(() =>
      EvidenceBundleManifest.parse({ ...validManifest(), schemaVersion: '2.0.0' }),
    ).toThrow();
    const malformed = validManifest();
    malformed.files[0]!.sha256 = 'not-a-digest';
    expect(() => EvidenceBundleManifest.parse(malformed)).toThrow();
  });

  it('accepts additive v1 minor versions but rejects a future major version', () => {
    expect(
      EvidenceBundleManifest.parse({
        ...validManifest(),
        schemaVersion: '1.1.0',
        compatibleExtension: { producer: 'fixture' },
      }).schemaVersion,
    ).toBe('1.1.0');
    expect(() =>
      EvidenceBundleManifest.parse({ ...validManifest(), schemaVersion: '2.0.0' }),
    ).toThrow(/unsupported evidence bundle schema version/);
  });
});
