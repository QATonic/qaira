import { Buffer } from 'node:buffer';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  HEALING_EVIDENCE_SCHEMA_VERSION,
  HealingEvidenceManifest,
  QairaError,
  ulid,
  type Artifact,
  type HealingEvidenceManifest as HealingEvidenceManifestType,
  type HealingEvidenceRerun,
  type HealingEvidenceVerdict,
  type LocatorFix,
} from '@qaira/shared';
import type { AuditLogger } from '../audit/audit-logger.js';
import { canonicalize } from '../audit/canonicalize.js';
import { sha256Hex } from '../audit/hash.js';
import type { Storage } from '../storage/db.js';
import { ArtifactsRepository } from '../storage/repositories/artifacts.js';
import { guardLocatorOnlyPatch } from './guard-locator-only-patch.js';
import type { LocatorPatchValidation } from './validate-locator-patch.js';

export type RecordHealingEvidenceOptions = {
  projectRoot: string;
  workflowId: string;
  testFile: string;
  /** Exact reported name of the healed test (recorded for targeted re-verification). */
  testName?: string;
  fix: LocatorFix;
  pageSnapshot: { url: string; html: string; accessibilityTree?: unknown };
  beforeContents: string;
  afterContents: string;
  validation: LocatorPatchValidation;
  verdict: HealingEvidenceVerdict;
  reruns?: HealingEvidenceRerun[];
  rollback?: HealingEvidenceManifestType['rollback'];
  supersedesEvidenceId?: string | null;
  storage: Storage;
  auditLogger: AuditLogger;
  evidenceId?: string;
  createdAt?: string;
};

export type CompleteHealingEvidenceOptions = {
  projectRoot: string;
  pending: HealingEvidenceManifestType;
  rerun: HealingEvidenceRerun;
  verdict: Exclude<HealingEvidenceVerdict, 'pending_reverification'>;
  rollback: HealingEvidenceManifestType['rollback'];
  storage: Storage;
  auditLogger: AuditLogger;
  evidenceId?: string;
  createdAt?: string;
};

export type HealingEvidenceRecord = {
  manifest: HealingEvidenceManifestType;
  artifact: Artifact;
  path: string;
};

export type PreparedHealingEvidence = HealingEvidenceRecord & {
  /** Unregistered journal file. It may already equal `path` after an interrupted rename. */
  stagedPath: string;
};

export type RecoverPreparedHealingPatchResult =
  | { status: 'applied' | 'already_applied' }
  | {
      status: 'rejected';
      reason:
        | 'source_missing'
        | 'source_changed'
        | 'locator_not_unique'
        | 'digest_mismatch'
        | 'semantic_guard_failed';
    };

export type HealingPatchRollbackResult =
  | { performed: true; restoredFileSha256: string }
  | {
      performed: false;
      reason: 'source_changed' | 'locator_not_unique' | 'digest_mismatch' | 'semantic_guard_failed';
    };

/**
 * Re-run the locator-only guard on a journaled patch before it is written. The guard first runs
 * when the evidence is recorded, but recovery and rollback read the patch back from `.qaira/`,
 * whose before/after digests are stored beside it — so a journal edited on disk could otherwise
 * publish any text. Every write of a heal to a source file therefore passes the same guard.
 */
function journaledPatchPassesGuard(
  manifest: HealingEvidenceManifestType,
  beforeContents: string,
): boolean {
  return (
    guardLocatorOnlyPatch({
      fileName: manifest.testFile,
      contents: beforeContents,
      oldLocator: manifest.patch.forward.from,
      newLocator: manifest.patch.forward.to,
    }).status === 'passed'
  );
}

function evidenceError(code: string, message: string, cause?: unknown): QairaError {
  return new QairaError({ code: `qaira.healing.evidence.${code}`, message, cause });
}

function safeSegment(value: string, label: string): void {
  if (!/^[a-zA-Z0-9_-]+$/u.test(value)) {
    throw evidenceError('unsafe_path', `${label} contains characters that are unsafe in a path.`);
  }
}

function assertInside(root: string, candidate: string): void {
  const relative = path.relative(root, candidate);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw evidenceError('unsafe_path', `Healing evidence path escapes the project: ${candidate}`);
  }
}

function evidenceDirectory(projectRoot: string, workflowId: string): string {
  safeSegment(workflowId, 'workflowId');
  const root = realpathSync(path.resolve(projectRoot));
  const directory = path.join(root, '.qaira', 'healing', workflowId);
  mkdirSync(directory, { recursive: true });
  const realDirectory = realpathSync(directory);
  assertInside(root, realDirectory);
  return realDirectory;
}

/** `p` with symlinks resolved in its longest existing prefix (the file may not exist yet). */
function realPathOf(p: string): string {
  const rest: string[] = [];
  let existing = p;
  while (!existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) return p;
    rest.unshift(path.basename(existing));
    existing = parent;
  }
  return path.join(realpathSync(existing), ...rest);
}

function projectRelativeFile(projectRoot: string, testFile: string): string {
  const root = realpathSync(path.resolve(projectRoot));
  const requested = path.isAbsolute(testFile)
    ? path.resolve(testFile)
    : path.resolve(root, testFile);
  // A relative path must not climb out of the project on its own.
  if (!path.isAbsolute(testFile)) assertInside(root, requested);
  // Compare real paths: an absolute path may name the project through a
  // symlinked directory (macOS /var → /private/var), and a link inside the
  // project must not lead out of it.
  const absolute = realPathOf(requested);
  assertInside(root, absolute);
  const relative = path.relative(root, absolute).replaceAll('\\', '/');
  if (relative.length === 0) {
    throw evidenceError('unsafe_path', 'Healing evidence requires a test file below the project.');
  }
  return relative;
}

function redactUrl(raw: string): string {
  try {
    const url = new URL(raw);
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    return url.toString();
  } catch {
    return raw.split(/[?#]/u, 1)[0] ?? '';
  }
}

function persistManifest(opts: {
  projectRoot: string;
  manifest: HealingEvidenceManifestType;
  storage: Storage;
  auditLogger: AuditLogger;
}): HealingEvidenceRecord {
  const manifest = HealingEvidenceManifest.parse(opts.manifest);
  safeSegment(manifest.evidenceId, 'evidenceId');
  const directory = evidenceDirectory(opts.projectRoot, manifest.workflowId);
  const absolute = path.join(directory, `${manifest.evidenceId}.json`);
  if (existsSync(absolute)) {
    throw evidenceError('already_exists', `Healing evidence already exists: ${absolute}`);
  }
  const temporary = `${absolute}.tmp-${process.pid}`;
  const contents = `${JSON.stringify(manifest, null, 2)}\n`;
  const root = realpathSync(path.resolve(opts.projectRoot));
  assertInside(root, absolute);
  const relative = path.relative(root, absolute).replaceAll('\\', '/');
  const artifact: Artifact = {
    id: manifest.evidenceId,
    workflowId: manifest.workflowId,
    skillId: 'heal.locator',
    type: 'HealingEvidence',
    path: relative,
    contentHash: sha256Hex(contents),
    confidence: manifest.proposal.confidence,
    createdAt: manifest.createdAt,
  };
  let published = false;
  try {
    writeFileSync(temporary, contents, { encoding: 'utf-8', flag: 'wx' });
    renameSync(temporary, absolute);
    published = true;
    opts.storage.db.transaction(() => {
      new ArtifactsRepository(opts.storage.db).create(artifact);
      opts.auditLogger.append({
        workflowId: manifest.workflowId,
        phase: 'SPECIALIZED',
        skillId: 'heal.locator',
        event: 'artifact.created',
        payload: {
          kind: 'healing_evidence',
          evidenceId: manifest.evidenceId,
          path: relative,
          verdict: manifest.verdict,
          supersedesEvidenceId: manifest.supersedesEvidenceId,
        },
        actor: 'system',
      });
    })();
  } catch (error) {
    rmSync(temporary, { force: true });
    if (published) rmSync(absolute, { force: true });
    throw evidenceError('persist_failed', 'Could not persist healing evidence atomically.', error);
  }
  return { manifest, artifact, path: relative };
}

function buildHealingEvidenceManifest(
  opts: RecordHealingEvidenceOptions,
): HealingEvidenceManifestType {
  const guard = guardLocatorOnlyPatch({
    fileName: opts.testFile,
    contents: opts.beforeContents,
    oldLocator: opts.fix.oldLocator,
    newLocator: opts.fix.newLocator,
  });
  if (guard.status === 'failed') {
    throw evidenceError('semantic_guard_failed', guard.detail);
  }
  if (opts.validation.status !== 'passed') {
    throw evidenceError(
      'validation_failed',
      'Cannot record an applied patch that failed validation.',
    );
  }
  const occurrences =
    opts.fix.oldLocator.length === 0
      ? 0
      : opts.beforeContents.split(opts.fix.oldLocator).length - 1;
  const expectedAfter = opts.beforeContents.replace(opts.fix.oldLocator, opts.fix.newLocator);
  if (occurrences !== 1 || expectedAfter !== opts.afterContents) {
    throw evidenceError(
      'patch_mismatch',
      'Healing evidence contents do not match one exact locator replacement.',
    );
  }
  const accessibilityTreeSha256 =
    opts.pageSnapshot.accessibilityTree === undefined
      ? null
      : sha256Hex(canonicalize(opts.pageSnapshot.accessibilityTree));
  const manifest = HealingEvidenceManifest.parse({
    schemaVersion: HEALING_EVIDENCE_SCHEMA_VERSION,
    kind: 'qaira.healing-evidence',
    evidenceId: opts.evidenceId ?? ulid(),
    workflowId: opts.workflowId,
    createdAt: opts.createdAt ?? new Date().toISOString(),
    supersedesEvidenceId: opts.supersedesEvidenceId ?? null,
    testFile: projectRelativeFile(opts.projectRoot, opts.testFile),
    ...(opts.testName !== undefined ? { testName: opts.testName } : {}),
    proposal: opts.fix,
    domEvidence: {
      url: redactUrl(opts.pageSnapshot.url),
      htmlSha256: sha256Hex(opts.pageSnapshot.html),
      htmlSizeBytes: Buffer.byteLength(opts.pageSnapshot.html, 'utf-8'),
      accessibilityTreeSha256,
    },
    patch: {
      format: 'locator-replacement-v1',
      beforeSha256: sha256Hex(opts.beforeContents),
      afterSha256: sha256Hex(opts.afterContents),
      forward: { from: opts.fix.oldLocator, to: opts.fix.newLocator },
      reverse: { from: opts.fix.newLocator, to: opts.fix.oldLocator },
    },
    semanticChecks: [
      {
        id: 'locator-only-ast-v1',
        status: 'passed',
        detail: `locator root preserved: ${guard.anchor}`,
        diagnosticCodes: [],
      },
      {
        id: opts.validation.profile,
        status: opts.validation.status,
        detail:
          `TypeScript ${opts.validation.compiler.version}; ` +
          `${opts.validation.beforeDiagnosticCount} before / ${opts.validation.afterDiagnosticCount} after`,
        diagnosticCodes: opts.validation.diagnostics.map((diagnostic) => diagnostic.code),
      },
    ],
    reruns: opts.reruns ?? [],
    verdict: opts.verdict,
    rollback: opts.rollback ?? { performed: false, restoredFileSha256: null },
  });
  return manifest;
}

/** Create an immutable evidence artifact for an applied locator proposal. */
export function recordHealingEvidence(opts: RecordHealingEvidenceOptions): HealingEvidenceRecord {
  return persistManifest({
    projectRoot: opts.projectRoot,
    manifest: buildHealingEvidenceManifest(opts),
    storage: opts.storage,
    auditLogger: opts.auditLogger,
  });
}

function preparedLocations(projectRoot: string, manifest: HealingEvidenceManifestType) {
  safeSegment(manifest.evidenceId, 'evidenceId');
  const root = realpathSync(path.resolve(projectRoot));
  const directory = evidenceDirectory(projectRoot, manifest.workflowId);
  const finalAbsolute = path.join(directory, `${manifest.evidenceId}.json`);
  const stagedAbsolute = path.join(directory, `${manifest.evidenceId}.prepared.json`);
  assertInside(root, finalAbsolute);
  assertInside(root, stagedAbsolute);
  return {
    root,
    finalAbsolute,
    stagedAbsolute,
    finalPath: path.relative(root, finalAbsolute).replaceAll('\\', '/'),
    stagedPath: path.relative(root, stagedAbsolute).replaceAll('\\', '/'),
  };
}

function artifactForManifest(
  manifest: HealingEvidenceManifestType,
  relativePath: string,
  contents: string,
): Artifact {
  return {
    id: manifest.evidenceId,
    workflowId: manifest.workflowId,
    skillId: 'heal.locator',
    type: 'HealingEvidence',
    path: relativePath,
    contentHash: sha256Hex(contents),
    confidence: manifest.proposal.confidence,
    createdAt: manifest.createdAt,
  };
}

/**
 * Write a redacted evidence journal before publishing the locator patch. The journal is not an
 * artifact until `commitPreparedHealingEvidence` runs after the guarded source write.
 */
export function prepareHealingEvidence(
  opts: RecordHealingEvidenceOptions,
): PreparedHealingEvidence {
  const manifest = buildHealingEvidenceManifest(opts);
  const locations = preparedLocations(opts.projectRoot, manifest);
  if (existsSync(locations.stagedAbsolute) || existsSync(locations.finalAbsolute)) {
    throw evidenceError(
      'already_exists',
      `Healing evidence transaction already exists: ${manifest.evidenceId}`,
    );
  }
  const contents = `${JSON.stringify(manifest, null, 2)}\n`;
  const temporary = `${locations.stagedAbsolute}.tmp-${process.pid}`;
  try {
    writeFileSync(temporary, contents, { encoding: 'utf-8', flag: 'wx' });
    renameSync(temporary, locations.stagedAbsolute);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw evidenceError('prepare_failed', 'Could not prepare healing evidence atomically.', error);
  }
  return {
    manifest,
    artifact: artifactForManifest(manifest, locations.finalPath, contents),
    path: locations.finalPath,
    stagedPath: locations.stagedPath,
  };
}

/** Register a prepared journal after the patch is published. Safe to retry after interruption. */
export function commitPreparedHealingEvidence(opts: {
  projectRoot: string;
  prepared: PreparedHealingEvidence;
  storage: Storage;
  auditLogger: AuditLogger;
}): HealingEvidenceRecord {
  const manifest = HealingEvidenceManifest.parse(opts.prepared.manifest);
  const locations = preparedLocations(opts.projectRoot, manifest);
  const expectedContents = `${JSON.stringify(manifest, null, 2)}\n`;
  const expectedHash = sha256Hex(expectedContents);
  const repository = new ArtifactsRepository(opts.storage.db);
  const registered = repository.findById(manifest.evidenceId);
  if (registered !== null) {
    if (
      registered.workflowId !== manifest.workflowId ||
      registered.path !== locations.finalPath ||
      registered.contentHash !== expectedHash
    ) {
      throw evidenceError('registration_mismatch', 'Prepared evidence ID is already registered.');
    }
    return { manifest, artifact: registered, path: locations.finalPath };
  }

  const stagedRequested = path.resolve(locations.root, opts.prepared.stagedPath);
  assertInside(locations.root, stagedRequested);
  let source = stagedRequested;
  if (!existsSync(source) && existsSync(locations.finalAbsolute)) source = locations.finalAbsolute;
  if (!existsSync(source)) {
    throw evidenceError('missing_prepared', 'Prepared healing evidence journal is missing.');
  }
  const sourceContents = readFileSync(source, 'utf-8');
  if (sha256Hex(sourceContents) !== expectedHash) {
    throw evidenceError('hash_mismatch', 'Prepared healing evidence journal changed.');
  }
  if (source !== locations.finalAbsolute) {
    if (existsSync(locations.finalAbsolute)) {
      throw evidenceError(
        'already_exists',
        `Healing evidence already exists: ${locations.finalAbsolute}`,
      );
    }
    renameSync(source, locations.finalAbsolute);
  }

  const artifact = artifactForManifest(manifest, locations.finalPath, expectedContents);
  try {
    opts.storage.db.transaction(() => {
      repository.create(artifact);
      opts.auditLogger.append({
        workflowId: manifest.workflowId,
        phase: 'SPECIALIZED',
        skillId: 'heal.locator',
        event: 'artifact.created',
        payload: {
          kind: 'healing_evidence',
          evidenceId: manifest.evidenceId,
          path: locations.finalPath,
          verdict: manifest.verdict,
          supersedesEvidenceId: manifest.supersedesEvidenceId,
        },
        actor: 'system',
      });
    })();
  } catch (error) {
    // Keep the renamed journal so crash recovery can retry registration without losing intent.
    throw evidenceError('commit_failed', 'Could not commit prepared healing evidence.', error);
  }
  return { manifest, artifact, path: locations.finalPath };
}

/** Remove an unregistered journal after a handled publication rejection or rollback. */
export function discardPreparedHealingEvidence(opts: {
  projectRoot: string;
  prepared: PreparedHealingEvidence;
  storage: Storage;
}): void {
  if (
    new ArtifactsRepository(opts.storage.db).findById(opts.prepared.manifest.evidenceId) !== null
  ) {
    return;
  }
  const locations = preparedLocations(opts.projectRoot, opts.prepared.manifest);
  const stagedRequested = path.resolve(locations.root, opts.prepared.stagedPath);
  assertInside(locations.root, stagedRequested);
  rmSync(stagedRequested, { force: true });
  rmSync(locations.finalAbsolute, { force: true });
}

/** Append a final verdict record without mutating the pending evidence artifact. */
export function completeHealingEvidence(
  opts: CompleteHealingEvidenceOptions,
): HealingEvidenceRecord {
  const pending = HealingEvidenceManifest.parse(opts.pending);
  if (pending.verdict !== 'pending_reverification') {
    throw evidenceError('not_pending', `Healing evidence ${pending.evidenceId} is already final.`);
  }
  const manifest = HealingEvidenceManifest.parse({
    ...pending,
    evidenceId: opts.evidenceId ?? ulid(),
    createdAt: opts.createdAt ?? new Date().toISOString(),
    supersedesEvidenceId: pending.evidenceId,
    reruns: [...pending.reruns, opts.rerun],
    verdict: opts.verdict,
    rollback: opts.rollback,
  });
  return persistManifest({
    projectRoot: opts.projectRoot,
    manifest,
    storage: opts.storage,
    auditLogger: opts.auditLogger,
  });
}

function readHealingEvidenceManifests(opts: {
  projectRoot: string;
  workflowId: string;
  storage: Storage;
}): HealingEvidenceManifestType[] {
  const records = new ArtifactsRepository(opts.storage.db).listByWorkflow(
    opts.workflowId,
    'HealingEvidence',
  );
  const root = realpathSync(path.resolve(opts.projectRoot));
  const manifests = records.map((artifact) => {
    const requested = path.resolve(root, artifact.path);
    assertInside(root, requested);
    const absolute = realpathSync(requested);
    assertInside(root, absolute);
    const contents = readFileSync(absolute, 'utf-8');
    if (sha256Hex(contents) !== artifact.contentHash) {
      throw evidenceError('hash_mismatch', `Healing evidence hash changed: ${artifact.path}`);
    }
    return HealingEvidenceManifest.parse(JSON.parse(contents));
  });
  return manifests;
}

/** Find the newest unsuperseded evidence record for crash recovery and inspection. */
export function findLatestHealingEvidence(opts: {
  projectRoot: string;
  workflowId: string;
  storage: Storage;
}): HealingEvidenceManifestType | null {
  const manifests = readHealingEvidenceManifests(opts);
  const superseded = new Set(
    manifests
      .map((manifest) => manifest.supersedesEvidenceId)
      .filter((id): id is string => id !== null),
  );
  return [...manifests].reverse().find((manifest) => !superseded.has(manifest.evidenceId)) ?? null;
}

/** Find the newest unsuperseded pending evidence record for workflow re-verification. */
export function findPendingHealingEvidence(opts: {
  projectRoot: string;
  workflowId: string;
  storage: Storage;
}): HealingEvidenceManifestType | null {
  const latest = findLatestHealingEvidence(opts);
  return latest?.verdict === 'pending_reverification' ? latest : null;
}

/** Find the newest valid evidence journal that has not yet been registered as an artifact. */
export function findPreparedHealingEvidence(opts: {
  projectRoot: string;
  workflowId: string;
  storage: Storage;
}): PreparedHealingEvidence | null {
  // A lookup must not create the directory (an empty one was left behind for
  // every workflow that never healed, live test).
  safeSegment(opts.workflowId, 'workflowId');
  if (
    !existsSync(path.join(path.resolve(opts.projectRoot), '.qaira', 'healing', opts.workflowId))
  ) {
    return null;
  }
  const directory = evidenceDirectory(opts.projectRoot, opts.workflowId);
  const root = realpathSync(path.resolve(opts.projectRoot));
  const registered = new Set(
    new ArtifactsRepository(opts.storage.db)
      .listByWorkflow(opts.workflowId, 'HealingEvidence')
      .map((artifact) => artifact.id),
  );
  const candidates: PreparedHealingEvidence[] = [];
  for (const fileName of readdirSync(directory)) {
    const match = /^([a-zA-Z0-9_-]+?)(\.prepared)?\.json$/u.exec(fileName);
    if (match === null) continue;
    const evidenceId = match[1]!;
    if (registered.has(evidenceId)) continue;
    const requested = path.join(directory, fileName);
    const stat = lstatSync(requested);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw evidenceError(
        'unsafe_path',
        `Prepared healing evidence is not a regular file: ${fileName}`,
      );
    }
    const absolute = realpathSync(requested);
    assertInside(root, absolute);
    const contents = readFileSync(absolute, 'utf-8');
    const manifest = HealingEvidenceManifest.parse(JSON.parse(contents));
    if (manifest.workflowId !== opts.workflowId || manifest.evidenceId !== evidenceId) {
      throw evidenceError(
        'journal_mismatch',
        `Prepared healing evidence identity changed: ${fileName}`,
      );
    }
    if (
      manifest.supersedesEvidenceId !== null ||
      (manifest.verdict !== 'pending_reverification' && manifest.verdict !== 'applied_unverified')
    ) {
      throw evidenceError(
        'journal_invalid',
        `Prepared healing evidence is not publishable: ${fileName}`,
      );
    }
    const locations = preparedLocations(opts.projectRoot, manifest);
    candidates.push({
      manifest,
      artifact: artifactForManifest(manifest, locations.finalPath, contents),
      path: locations.finalPath,
      stagedPath: path.relative(root, absolute).replaceAll('\\', '/'),
    });
  }
  candidates.sort((a, b) => a.manifest.createdAt.localeCompare(b.manifest.createdAt));
  return candidates.at(-1) ?? null;
}

/** Complete the exact evidence-bound source write after a process interruption. */
export function recoverPreparedHealingPatch(opts: {
  projectRoot: string;
  prepared: PreparedHealingEvidence;
}): RecoverPreparedHealingPatchResult {
  const manifest = HealingEvidenceManifest.parse(opts.prepared.manifest);
  const root = realpathSync(path.resolve(opts.projectRoot));
  const requested = path.resolve(root, manifest.testFile);
  assertInside(root, requested);
  if (!existsSync(requested)) return { status: 'rejected', reason: 'source_missing' };
  const absolute = realpathSync(requested);
  assertInside(root, absolute);
  const current = readFileSync(absolute, 'utf-8');
  const currentHash = sha256Hex(current);
  if (currentHash === manifest.patch.afterSha256) return { status: 'already_applied' };
  if (currentHash !== manifest.patch.beforeSha256) {
    return { status: 'rejected', reason: 'source_changed' };
  }
  const from = manifest.patch.forward.from;
  const occurrences = from.length === 0 ? 0 : current.split(from).length - 1;
  if (occurrences !== 1) return { status: 'rejected', reason: 'locator_not_unique' };
  const patched = current.replace(from, manifest.patch.forward.to);
  if (sha256Hex(patched) !== manifest.patch.afterSha256) {
    return { status: 'rejected', reason: 'digest_mismatch' };
  }
  if (!journaledPatchPassesGuard(manifest, current)) {
    return { status: 'rejected', reason: 'semantic_guard_failed' };
  }
  writeFileSync(absolute, patched, 'utf-8');
  return { status: 'applied' };
}

/** Reverse an evidenced patch only while the file still matches the recorded applied digest. */
export function rollbackHealingPatch(opts: {
  projectRoot: string;
  evidence: HealingEvidenceManifestType;
}): HealingPatchRollbackResult {
  const evidence = HealingEvidenceManifest.parse(opts.evidence);
  const root = realpathSync(path.resolve(opts.projectRoot));
  const requested = path.resolve(root, evidence.testFile);
  assertInside(root, requested);
  const absolute = realpathSync(requested);
  assertInside(root, absolute);
  const current = readFileSync(absolute, 'utf-8');
  if (sha256Hex(current) !== evidence.patch.afterSha256) {
    return { performed: false, reason: 'source_changed' };
  }
  const from = evidence.patch.reverse.from;
  const occurrences = from.length === 0 ? 0 : current.split(from).length - 1;
  if (occurrences !== 1) {
    return { performed: false, reason: 'locator_not_unique' };
  }
  const restored = current.replace(from, evidence.patch.reverse.to);
  const restoredFileSha256 = sha256Hex(restored);
  if (restoredFileSha256 !== evidence.patch.beforeSha256) {
    return { performed: false, reason: 'digest_mismatch' };
  }
  // The schema pins reverse to the inverse of forward, so guarding forward on the restored
  // contents proves the rollback undoes a locator-only swap and nothing else.
  if (!journaledPatchPassesGuard(evidence, restored)) {
    return { performed: false, reason: 'semantic_guard_failed' };
  }
  writeFileSync(absolute, restored, 'utf-8');
  return { performed: true, restoredFileSha256 };
}
