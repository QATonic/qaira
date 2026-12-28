import { z } from 'zod';
import { Artifact } from './artifact.js';

export const EVIDENCE_BUNDLE_SCHEMA_VERSION = '1.1.0' as const;
export const EvidenceBundleSchemaVersion = z
  .string()
  .regex(/^1\.\d+\.\d+$/, 'unsupported evidence bundle schema version');

export const Sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);

export const EvidenceBundleFile = z.object({
  path: z.string().min(1),
  // `generated`: a test file as the write skill produced it (from the audit
  // log); `results`: the workflow's runs and test results (schema 1.1).
  kind: z.enum(['workflow', 'audit', 'artifact', 'generated', 'results']),
  sha256: Sha256Hex,
  sizeBytes: z.number().int().nonnegative(),
  artifactId: z.string().optional(),
});
export type EvidenceBundleFile = z.infer<typeof EvidenceBundleFile>;

export const EvidenceBundleManifest = z.object({
  schemaVersion: EvidenceBundleSchemaVersion,
  bundleId: z.string().min(1),
  createdAt: z.string().datetime({ offset: true }),
  workflowId: z.string().min(1),
  workflowPath: z.literal('workflow.json'),
  audit: z.object({
    path: z.literal('audit.jsonl'),
    entryCount: z.number().int().nonnegative(),
    firstEntryHash: Sha256Hex.nullable(),
    lastEntryHash: Sha256Hex.nullable(),
  }),
  artifacts: z.array(
    z.object({
      metadata: Artifact,
      bundlePath: z.string().min(1),
    }),
  ),
  files: z.array(EvidenceBundleFile).min(2),
  signature: z
    .object({
      algorithm: z.literal('ed25519'),
      keyId: z.string().min(1),
      publicKeySha256: Sha256Hex,
      path: z.literal('manifest.sig'),
    })
    .optional(),
});
export type EvidenceBundleManifest = z.infer<typeof EvidenceBundleManifest>;
