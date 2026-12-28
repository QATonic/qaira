import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  AuditEntry,
  EVIDENCE_BUNDLE_SCHEMA_VERSION,
  EvidenceBundleManifest,
  QairaError,
  Workflow,
  type EvidenceBundleFile,
  type EvidenceBundleManifest as EvidenceBundleManifestType,
  ulid,
} from '@qaira/shared';
import { AuditLogger, computeEntryHash } from '../audit/audit-logger.js';
import type { Storage } from '../storage/db.js';
import { ArtifactsRepository } from '../storage/repositories/artifacts.js';
import { WorkflowsRepository } from '../storage/repositories/workflows.js';
import {
  inspectEvidenceSigningPrivateKey,
  signEvidenceManifest,
  verifyEvidenceManifestSignature,
  type EvidenceSigningKeyInput,
} from './signing.js';

export interface ExportEvidenceBundleOptions {
  projectRoot: string;
  outputDir: string;
  workflowId: string;
  storage: Storage;
  bundleId?: string;
  createdAt?: string;
  signing?: {
    privateKey: EvidenceSigningKeyInput;
    keyId?: string;
  };
}

export interface VerifyEvidenceBundleOptions {
  publicKey?: EvidenceSigningKeyInput;
  requireSignature?: boolean;
}

export interface ExportEvidenceBundleResult {
  outputDir: string;
  manifest: EvidenceBundleManifestType;
  manifestSha256: string;
}

export interface VerifyEvidenceBundleResult {
  valid: true;
  workflowId: string;
  fileCount: number;
  auditEntryCount: number;
  artifactCount: number;
  manifestSha256: string;
  signed: boolean;
  signatureKeyId?: string;
  signaturePublicKeySha256?: string;
}

function evidenceError(
  code: string,
  message: string,
  opts: { detail?: string; workflowId?: string; cause?: unknown } = {},
): QairaError {
  return new QairaError({ code: `qaira.evidence.${code}`, message, ...opts });
}

function sha256Bytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function readDigest(filePath: string): { sha256: string; sizeBytes: number } {
  const bytes = readFileSync(filePath);
  return { sha256: sha256Bytes(bytes), sizeBytes: bytes.byteLength };
}

function assertSafeBundlePath(relativePath: string): void {
  const normalized = relativePath.replaceAll('\\', '/');
  if (
    path.posix.isAbsolute(normalized) ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.includes('/../')
  ) {
    throw evidenceError('unsafe_path', `Bundle contains an unsafe path: ${relativePath}`);
  }
}

function resolveProjectFile(projectRoot: string, artifactPath: string, workflowId: string): string {
  const absolute = path.resolve(projectRoot, artifactPath);
  const relative = path.relative(projectRoot, absolute);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw evidenceError(
      'artifact_outside_project',
      `Artifact is outside the project: ${artifactPath}`,
      {
        workflowId,
      },
    );
  }
  if (!existsSync(absolute)) return absolute;
  const realRoot = realpathSync(projectRoot);
  const realFile = realpathSync(absolute);
  const realRelative = path.relative(realRoot, realFile);
  if (
    realRelative === '..' ||
    realRelative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(realRelative)
  ) {
    throw evidenceError(
      'artifact_outside_project',
      `Artifact symlink resolves outside the project: ${artifactPath}`,
      { workflowId },
    );
  }
  return realFile;
}

function safeBasename(filePath: string): string {
  const cleaned = path.basename(filePath).replace(/[^a-zA-Z0-9._-]/g, '_');
  return cleaned.length > 0 ? cleaned : 'artifact.bin';
}

/** The files of the last write.* output recorded in the audit log. */
function generatedFilesOf(
  entries: ReadonlyArray<{ event: string; skillId: string | null; payload: unknown }>,
): Array<{ path: string; contents: string }> {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    const payload = entry.payload as { kind?: unknown; output?: { files?: unknown } } | null;
    if (
      entry.event !== 'artifact.created' ||
      entry.skillId === null ||
      !entry.skillId.startsWith('write.') ||
      payload?.kind !== 'skill_output' ||
      !Array.isArray(payload.output?.files)
    ) {
      continue;
    }
    return (payload.output.files as Array<{ path?: unknown; contents?: unknown }>).flatMap((f) =>
      typeof f.path === 'string' && typeof f.contents === 'string'
        ? [{ path: f.path, contents: f.contents }]
        : [],
    );
  }
  return [];
}

/** The workflow's runs, each with its test results (classification included). */
function runResultsOf(
  storage: Storage,
  workflowId: string,
): { runs: Array<Record<string, unknown> & { tests: unknown[] }> } {
  const runs = storage.db
    .prepare(
      `SELECT id, status, passed_count AS passedCount, failed_count AS failedCount,
              flaky_count AS flakyCount, skipped_count AS skippedCount,
              duration_ms AS durationMs, started_at AS startedAt, finished_at AS finishedAt
         FROM runs WHERE workflow_id = ? ORDER BY started_at, id`,
    )
    .all(workflowId) as Array<Record<string, unknown> & { id: string }>;
  const tests = storage.db.prepare(
    `SELECT test_name AS testName, test_file AS testFile, status, duration_ms AS durationMs,
            error_message AS errorMessage, classification_json AS classification
       FROM test_results WHERE run_id = ? ORDER BY rowid`,
  );
  return {
    runs: runs.map((run) => ({
      ...run,
      tests: (tests.all(run.id) as Array<Record<string, unknown>>).map((t) => ({
        ...t,
        classification:
          typeof t['classification'] === 'string'
            ? (JSON.parse(t['classification']) as unknown)
            : null,
      })),
    })),
  };
}

function addFile(
  files: EvidenceBundleFile[],
  bundleRoot: string,
  relativePath: string,
  kind: EvidenceBundleFile['kind'],
  artifactId?: string,
): void {
  const digest = readDigest(path.join(bundleRoot, ...relativePath.split('/')));
  files.push({ path: relativePath, kind, ...digest, ...(artifactId ? { artifactId } : {}) });
}

function listBundleFiles(bundleRoot: string, currentDir = bundleRoot): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
    const absolute = path.join(currentDir, entry.name);
    const relative = path.relative(bundleRoot, absolute).split(path.sep).join('/');
    if (entry.isSymbolicLink() || lstatSync(absolute).isSymbolicLink()) {
      throw evidenceError(
        'unsupported_file',
        `Evidence bundle contains a symbolic link: ${relative}`,
      );
    }
    if (entry.isDirectory()) {
      files.push(...listBundleFiles(bundleRoot, absolute));
    } else if (entry.isFile()) {
      files.push(relative);
    } else {
      throw evidenceError(
        'unsupported_file',
        `Evidence bundle contains an unsupported file: ${relative}`,
      );
    }
  }
  return files;
}

export function exportEvidenceBundle(
  opts: ExportEvidenceBundleOptions,
): ExportEvidenceBundleResult {
  const projectRoot = path.resolve(opts.projectRoot);
  const outputDir = path.resolve(opts.outputDir);
  if (existsSync(outputDir)) {
    throw evidenceError('output_exists', `Evidence output already exists: ${outputDir}`, {
      workflowId: opts.workflowId,
      detail: 'Choose a new directory; evidence export never overwrites an existing bundle.',
    });
  }

  const workflow = new WorkflowsRepository(opts.storage.db).findById(opts.workflowId);
  if (workflow === null) {
    throw evidenceError('workflow_not_found', `Workflow ${opts.workflowId} was not found.`, {
      workflowId: opts.workflowId,
    });
  }

  const tempDir = `${outputDir}.tmp-${process.pid}-${Date.now()}`;
  try {
    mkdirSync(tempDir, { recursive: true });
    const files: EvidenceBundleFile[] = [];

    writeFileSync(path.join(tempDir, 'workflow.json'), JSON.stringify(workflow, null, 2) + '\n');
    addFile(files, tempDir, 'workflow.json', 'workflow');

    const auditEntries = new AuditLogger(opts.storage.db).listEntries({
      workflowId: opts.workflowId,
    });
    const auditJsonl = auditEntries.map((entry) => JSON.stringify(entry)).join('\n');
    writeFileSync(
      path.join(tempDir, 'audit.jsonl'),
      auditJsonl + (auditEntries.length ? '\n' : ''),
    );
    addFile(files, tempDir, 'audit.jsonl', 'audit');

    const artifactRecords = new ArtifactsRepository(opts.storage.db).listByWorkflow(
      opts.workflowId,
    );
    const artifacts: EvidenceBundleManifestType['artifacts'] = [];
    for (const [index, artifact] of artifactRecords.entries()) {
      const sourcePath = resolveProjectFile(projectRoot, artifact.path, opts.workflowId);
      if (!existsSync(sourcePath) || !statSync(sourcePath).isFile()) {
        throw evidenceError('artifact_missing', `Artifact file is missing: ${artifact.path}`, {
          workflowId: opts.workflowId,
        });
      }
      const sourceDigest = readDigest(sourcePath);
      if (sourceDigest.sha256 !== artifact.contentHash) {
        throw evidenceError('artifact_hash_mismatch', `Artifact hash changed: ${artifact.path}`, {
          workflowId: opts.workflowId,
        });
      }
      const bundlePath = `artifacts/${String(index + 1).padStart(4, '0')}-${safeBasename(sourcePath)}`;
      const destination = path.join(tempDir, ...bundlePath.split('/'));
      mkdirSync(path.dirname(destination), { recursive: true });
      copyFileSync(sourcePath, destination);
      addFile(files, tempDir, bundlePath, 'artifact', artifact.id);
      artifacts.push({ metadata: artifact, bundlePath });
    }

    // The tests as generated, from the write skill's recorded output (the
    // files on disk may since have been edited), and what happened when they
    // ran (OpenAI live run: bundles had neither).
    for (const file of generatedFilesOf(auditEntries)) {
      const bundlePath = `generated/${file.path.replaceAll('\\', '/').replace(/^\/+/u, '')}`;
      assertSafeBundlePath(bundlePath);
      const destination = path.join(tempDir, ...bundlePath.split('/'));
      mkdirSync(path.dirname(destination), { recursive: true });
      writeFileSync(destination, file.contents);
      addFile(files, tempDir, bundlePath, 'generated');
    }
    const results = runResultsOf(opts.storage, opts.workflowId);
    if (results.runs.length > 0) {
      writeFileSync(path.join(tempDir, 'results.json'), JSON.stringify(results, null, 2) + '\n');
      addFile(files, tempDir, 'results.json', 'results');
    }

    let signatureMetadata: EvidenceBundleManifestType['signature'];
    if (opts.signing !== undefined) {
      try {
        const keyInfo = inspectEvidenceSigningPrivateKey(
          opts.signing.privateKey,
          opts.signing.keyId,
        );
        signatureMetadata = { ...keyInfo, path: 'manifest.sig' };
      } catch (error) {
        throw evidenceError('signing_key_invalid', 'Evidence signing key is invalid.', {
          workflowId: opts.workflowId,
          cause: error,
        });
      }
    }

    const manifest = EvidenceBundleManifest.parse({
      schemaVersion: EVIDENCE_BUNDLE_SCHEMA_VERSION,
      bundleId: opts.bundleId ?? ulid(),
      createdAt: opts.createdAt ?? new Date().toISOString(),
      workflowId: opts.workflowId,
      workflowPath: 'workflow.json',
      audit: {
        path: 'audit.jsonl',
        entryCount: auditEntries.length,
        firstEntryHash: auditEntries[0]?.hash ?? null,
        lastEntryHash: auditEntries.at(-1)?.hash ?? null,
      },
      artifacts,
      files,
      ...(signatureMetadata === undefined ? {} : { signature: signatureMetadata }),
    });
    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
    const manifestSha256 = sha256Bytes(manifestBytes);
    writeFileSync(path.join(tempDir, 'manifest.json'), manifestBytes);
    writeFileSync(path.join(tempDir, 'manifest.sha256'), `${manifestSha256}  manifest.json\n`);
    if (opts.signing !== undefined) {
      const signed = signEvidenceManifest(
        manifestBytes,
        opts.signing.privateKey,
        opts.signing.keyId,
      );
      writeFileSync(path.join(tempDir, 'manifest.sig'), `${signed.signature.toString('base64')}\n`);
    }
    renameSync(tempDir, outputDir);
    return { outputDir, manifest, manifestSha256 };
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true });
    throw error;
  }
}

export function verifyEvidenceBundle(
  bundleDirInput: string,
  opts: VerifyEvidenceBundleOptions = {},
): VerifyEvidenceBundleResult {
  const bundleDir = path.resolve(bundleDirInput);
  try {
    const manifestPath = path.join(bundleDir, 'manifest.json');
    const checksumPath = path.join(bundleDir, 'manifest.sha256');
    const manifestBytes = readFileSync(manifestPath);
    const manifestSha256 = sha256Bytes(manifestBytes);
    const expectedManifestSha = readFileSync(checksumPath, 'utf-8').trim().split(/\s+/)[0];
    if (expectedManifestSha !== manifestSha256) {
      throw evidenceError('manifest_hash_mismatch', 'Evidence manifest checksum does not match.');
    }

    const manifest = EvidenceBundleManifest.parse(JSON.parse(manifestBytes.toString('utf-8')));
    if (manifest.signature === undefined && opts.requireSignature === true) {
      throw evidenceError('signature_required', 'Evidence bundle is not signed.');
    }
    if (manifest.signature !== undefined) {
      if (opts.publicKey === undefined) {
        throw evidenceError(
          'verification_key_missing',
          `Evidence bundle is signed by ${manifest.signature.keyId}, but no trusted public key is configured.`,
        );
      }
      const signaturePath = path.join(bundleDir, manifest.signature.path);
      if (!existsSync(signaturePath) || !statSync(signaturePath).isFile()) {
        throw evidenceError('signature_missing', 'Evidence manifest signature file is missing.');
      }
      const encodedSignature = readFileSync(signaturePath, 'utf-8').trim();
      if (!/^[A-Za-z0-9+/]{86}==$/.test(encodedSignature)) {
        throw evidenceError('signature_invalid', 'Evidence manifest signature is malformed.');
      }
      let verifiedSignature: { valid: boolean; publicKeySha256: string };
      try {
        verifiedSignature = verifyEvidenceManifestSignature(
          manifestBytes,
          Buffer.from(encodedSignature, 'base64'),
          opts.publicKey,
        );
      } catch (error) {
        throw evidenceError('verification_key_invalid', 'Evidence verification key is invalid.', {
          cause: error,
        });
      }
      if (verifiedSignature.publicKeySha256 !== manifest.signature.publicKeySha256) {
        throw evidenceError(
          'verification_key_mismatch',
          `Trusted public key does not match signature key ${manifest.signature.keyId}.`,
        );
      }
      if (!verifiedSignature.valid) {
        throw evidenceError('signature_invalid', 'Evidence manifest signature does not match.');
      }
    }
    const seenPaths = new Set<string>();
    for (const file of manifest.files) {
      assertSafeBundlePath(file.path);
      if (seenPaths.has(file.path)) {
        throw evidenceError('duplicate_path', `Evidence manifest repeats path: ${file.path}`);
      }
      seenPaths.add(file.path);
      const absolute = path.join(bundleDir, ...file.path.split('/'));
      const actual = readDigest(absolute);
      if (actual.sha256 !== file.sha256 || actual.sizeBytes !== file.sizeBytes) {
        throw evidenceError(
          'file_hash_mismatch',
          `Evidence file failed verification: ${file.path}`,
          {
            workflowId: manifest.workflowId,
          },
        );
      }
    }

    const declaredPaths = new Set([
      'manifest.json',
      'manifest.sha256',
      ...(manifest.signature === undefined ? [] : [manifest.signature.path]),
      ...seenPaths,
    ]);
    const unexpectedPath = listBundleFiles(bundleDir).find((file) => !declaredPaths.has(file));
    if (unexpectedPath !== undefined) {
      throw evidenceError(
        'unexpected_file',
        `Evidence bundle contains an undeclared file: ${unexpectedPath}`,
        { workflowId: manifest.workflowId },
      );
    }

    const workflowFile = manifest.files.find(
      (file) => file.kind === 'workflow' && file.path === manifest.workflowPath,
    );
    const auditFile = manifest.files.find(
      (file) => file.kind === 'audit' && file.path === manifest.audit.path,
    );
    if (workflowFile === undefined || auditFile === undefined) {
      throw evidenceError(
        'required_file_missing',
        'Evidence manifest does not declare its workflow and audit files.',
      );
    }

    const workflow = Workflow.parse(
      JSON.parse(readFileSync(path.join(bundleDir, manifest.workflowPath), 'utf-8')),
    );
    if (workflow.id !== manifest.workflowId) {
      throw evidenceError('workflow_mismatch', 'Workflow identity does not match the manifest.');
    }

    const auditText = readFileSync(path.join(bundleDir, manifest.audit.path), 'utf-8').trim();
    const auditEntries = auditText.length
      ? auditText.split('\n').map((line) => AuditEntry.parse(JSON.parse(line)))
      : [];
    if (auditEntries.length !== manifest.audit.entryCount) {
      throw evidenceError('audit_count_mismatch', 'Audit entry count does not match the manifest.');
    }
    for (const entry of auditEntries) {
      if (entry.workflowId !== manifest.workflowId || computeEntryHash(entry) !== entry.hash) {
        throw evidenceError('audit_hash_mismatch', `Audit entry failed verification: ${entry.id}`, {
          workflowId: manifest.workflowId,
        });
      }
    }
    if (
      (auditEntries[0]?.hash ?? null) !== manifest.audit.firstEntryHash ||
      (auditEntries.at(-1)?.hash ?? null) !== manifest.audit.lastEntryHash
    ) {
      throw evidenceError('audit_boundary_mismatch', 'Audit boundary hashes do not match.');
    }

    for (const artifact of manifest.artifacts) {
      if (artifact.metadata.workflowId !== manifest.workflowId) {
        throw evidenceError('artifact_workflow_mismatch', 'Artifact belongs to another workflow.');
      }
      const file = manifest.files.find(
        (candidate) =>
          candidate.kind === 'artifact' &&
          candidate.artifactId === artifact.metadata.id &&
          candidate.path === artifact.bundlePath,
      );
      if (file === undefined || file.sha256 !== artifact.metadata.contentHash) {
        throw evidenceError('artifact_manifest_mismatch', `Artifact metadata failed verification.`);
      }
    }

    return {
      valid: true,
      workflowId: manifest.workflowId,
      fileCount: manifest.files.length,
      auditEntryCount: auditEntries.length,
      artifactCount: manifest.artifacts.length,
      manifestSha256,
      signed: manifest.signature !== undefined,
      ...(manifest.signature === undefined
        ? {}
        : {
            signatureKeyId: manifest.signature.keyId,
            signaturePublicKeySha256: manifest.signature.publicKeySha256,
          }),
    };
  } catch (error) {
    if (error instanceof QairaError) throw error;
    throw evidenceError('invalid_bundle', `Evidence bundle is invalid: ${bundleDir}`, {
      cause: error,
    });
  }
}
