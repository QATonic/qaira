/**
 * Signed per-workflow artifact manifests (v0.6 "signed artifact manifest
 * preview"; the roadmap's "verified local history" audit level).
 *
 * When a workflow finishes, its registered artifacts are listed with their
 * SHA-256 in `.qaira/manifests/<workflowId>.json`, together with the audit
 * chain head at that moment. The manifest is signed (Ed25519, detached
 * `.sig`) when evidence signing is configured, and its own hash is appended to
 * the audit log, so a changed manifest is detectable even when unsigned.
 * `verifyWorkflowManifests` reports missing, modified and mismatched files.
 */
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { AuditLogger } from '../audit/audit-logger.js';
import type { Storage } from '../storage/db.js';
import { ArtifactsRepository } from '../storage/repositories/artifacts.js';
import { WorkflowsRepository } from '../storage/repositories/workflows.js';
import {
  signEvidenceManifest,
  verifyEvidenceManifestSignature,
  type EvidenceSigningKeyInput,
} from './signing.js';

export const WORKFLOW_MANIFEST_SCHEMA_VERSION = '1.0.0';
const MANIFEST_DIR = path.join('.qaira', 'manifests');
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);

export type WorkflowManifest = {
  schemaVersion: string;
  workflowId: string;
  command: string;
  status: string;
  sealedAt: string;
  artifacts: Array<{
    id: string;
    type: string;
    path: string;
    sha256: string;
    sizeBytes: number | null;
  }>;
  audit: { entryCount: number; lastEntryHash: string | null };
};

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

function manifestPath(projectRoot: string, workflowId: string): string {
  return path.join(projectRoot, MANIFEST_DIR, `${workflowId}.json`);
}

/**
 * Seal a finished workflow: write its artifact manifest (and signature when a
 * signing key is given) and audit the manifest's hash. Returns null for a
 * workflow that has not finished or is already sealed (sealing is one-shot:
 * the first manifest is the record).
 *
 * @param opts.signing Ed25519 private key (and key id) when evidence signing is configured.
 */
export function sealWorkflowManifest(opts: {
  storage: Storage;
  auditLogger: AuditLogger;
  projectRoot: string;
  workflowId: string;
  signing?: { privateKey: EvidenceSigningKeyInput; keyId?: string };
  now?: Date;
}): { path: string; sha256: string; signed: boolean } | null {
  const workflow = new WorkflowsRepository(opts.storage.db).findById(opts.workflowId);
  if (workflow === null || !TERMINAL.has(workflow.status)) return null;
  const file = manifestPath(opts.projectRoot, workflow.id);
  if (existsSync(file)) return null;

  const artifacts = new ArtifactsRepository(opts.storage.db)
    .listByWorkflow(workflow.id)
    .map((a) => {
      const abs = path.resolve(opts.projectRoot, a.path);
      let sizeBytes: number | null = null;
      try {
        sizeBytes = readFileSync(abs).byteLength;
      } catch {
        /* recorded as missing at verify time */
      }
      return {
        id: a.id,
        type: a.type,
        path: a.path.split(path.sep).join('/'),
        sha256: a.contentHash,
        sizeBytes,
      };
    });
  const entries = opts.auditLogger.listEntries({ workflowId: workflow.id });
  const manifest: WorkflowManifest = {
    schemaVersion: WORKFLOW_MANIFEST_SCHEMA_VERSION,
    workflowId: workflow.id,
    command: workflow.command,
    status: workflow.status,
    sealedAt: (opts.now ?? new Date()).toISOString(),
    artifacts,
    audit: { entryCount: entries.length, lastEntryHash: entries.at(-1)?.hash ?? null },
  };
  const bytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
  mkdirSync(path.dirname(file), { recursive: true });
  let signed = false;
  if (opts.signing !== undefined) {
    const { signature } = signEvidenceManifest(bytes, opts.signing.privateKey, opts.signing.keyId);
    writeFileSync(`${file}.sig`, `${signature.toString('base64')}\n`);
    signed = true;
  }
  // Atomic: a manifest is either complete or absent.
  writeFileSync(`${file}.tmp`, bytes);
  renameSync(`${file}.tmp`, file);
  const digest = sha256(bytes);
  opts.auditLogger.append({
    workflowId: workflow.id,
    phase: 'REPORTING',
    skillId: null,
    event: 'artifact.created',
    payload: {
      kind: 'workflow_manifest',
      path: path.join(MANIFEST_DIR, `${workflow.id}.json`).split(path.sep).join('/'),
      sha256: digest,
      artifactCount: artifacts.length,
      signed,
    },
    actor: 'system',
  });
  return { path: file, sha256: digest, signed };
}

export type ManifestProblem = {
  workflowId: string;
  kind:
    | 'manifest_modified'
    | 'manifest_unrecorded'
    | 'signature_invalid'
    | 'signature_missing'
    | 'artifact_missing'
    | 'artifact_modified'
    | 'artifact_mismatched';
  path?: string;
  detail: string;
};

export type ManifestVerification = {
  checked: number;
  signed: number;
  problems: ManifestProblem[];
};

/**
 * Verify every sealed manifest in the project: its bytes match the hash in
 * the audit log, its signature (when present, and a public key is given) is
 * valid, each listed artifact exists with the sealed SHA-256, and the
 * artifacts table still agrees with it.
 *
 * @param opts.publicKey Trusted Ed25519 public key; signatures are checked only with one.
 * @param opts.requireSignature Report unsigned manifests (when signing is enabled).
 */
export function verifyWorkflowManifests(opts: {
  storage: Storage;
  auditLogger: AuditLogger;
  projectRoot: string;
  publicKey?: EvidenceSigningKeyInput;
  requireSignature?: boolean;
}): ManifestVerification {
  const dir = path.join(opts.projectRoot, MANIFEST_DIR);
  const result: ManifestVerification = { checked: 0, signed: 0, problems: [] };
  if (!existsSync(dir)) return result;
  const artifactsRepo = new ArtifactsRepository(opts.storage.db);
  for (const name of readdirSync(dir)
    .filter((n) => n.endsWith('.json'))
    .sort()) {
    const file = path.join(dir, name);
    const workflowId = name.slice(0, -'.json'.length);
    const problem = (p: Omit<ManifestProblem, 'workflowId'>): void => {
      result.problems.push({ workflowId, ...p });
    };
    result.checked += 1;
    const bytes = readFileSync(file);
    const recorded = opts.auditLogger
      .listEntries({ workflowId })
      .map((e) => e.payload as Record<string, unknown>)
      .filter((p) => p['kind'] === 'workflow_manifest')
      .at(-1);
    if (recorded === undefined) {
      problem({
        kind: 'manifest_unrecorded',
        detail: 'the audit log has no record of this manifest',
      });
    } else if (recorded['sha256'] !== sha256(bytes)) {
      problem({ kind: 'manifest_modified', detail: 'the manifest changed after it was sealed' });
    }
    const sigFile = `${file}.sig`;
    if (existsSync(sigFile)) {
      result.signed += 1;
      if (opts.publicKey !== undefined) {
        const signature = Buffer.from(readFileSync(sigFile, 'utf-8').trim(), 'base64');
        if (!verifyEvidenceManifestSignature(bytes, signature, opts.publicKey).valid) {
          problem({
            kind: 'signature_invalid',
            detail: 'the signature does not match the trusted public key',
          });
        }
      }
    } else if (opts.requireSignature === true) {
      problem({
        kind: 'signature_missing',
        detail: 'evidence signing is enabled but this manifest is unsigned',
      });
    }
    let manifest: WorkflowManifest;
    try {
      manifest = JSON.parse(bytes.toString('utf-8')) as WorkflowManifest;
    } catch {
      problem({ kind: 'manifest_modified', detail: 'the manifest is not valid JSON' });
      continue;
    }
    const current = new Map(artifactsRepo.listByWorkflow(workflowId).map((a) => [a.id, a]));
    for (const a of manifest.artifacts) {
      const abs = path.resolve(opts.projectRoot, a.path);
      if (!existsSync(abs)) {
        problem({ kind: 'artifact_missing', path: a.path, detail: `${a.path} is missing` });
      } else if (sha256(readFileSync(abs)) !== a.sha256) {
        problem({
          kind: 'artifact_modified',
          path: a.path,
          detail: `${a.path} changed after the workflow finished`,
        });
      }
      const row = current.get(a.id);
      if (row === undefined || row.contentHash !== a.sha256) {
        problem({
          kind: 'artifact_mismatched',
          path: a.path,
          detail: `the artifacts table no longer matches the manifest for ${a.path}`,
        });
      }
    }
  }
  return result;
}
