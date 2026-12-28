import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { QairaError } from '@qaira/shared';
import type { AuditEvent } from '@qaira/shared';
import type { AuditLogger } from '../audit/audit-logger.js';
import type { Storage } from '../storage/db.js';

const BASELINE_UPDATE_SCHEMA_VERSION = 1 as const;

export type BaselineUpdateFaultPoint = 'after_prepare' | 'after_apply' | 'after_commit';

export interface BaselineUpdateKeyInput {
  baselineId: string;
  sourceId: string;
  targetImagePath: string;
  sourceSha256: string;
}

export interface PreparedBaselineUpdate {
  schemaVersion: typeof BASELINE_UPDATE_SCHEMA_VERSION;
  kind: 'qaira.baseline-update';
  idempotencyKey: string;
  workflowId: string;
  baselineId: string;
  sourceId: string;
  sourceImagePath: string;
  targetImagePath: string;
  stagedImagePath: string;
  sourceSha256: string;
  previousSha256: string | null;
  previousImagePath: string | null;
  actor: 'human' | 'system' | 'agent';
  reason: string;
  sourceRevision: string | null;
  preparedAt: string;
}

export interface ExecuteBaselineUpdateOptions {
  projectRoot: string;
  workflowId: string;
  baselineId: string;
  sourceId: string;
  sourceImagePath: string;
  targetImagePath: string;
  actor: PreparedBaselineUpdate['actor'];
  reason: string;
  storage: Storage;
  auditLogger: AuditLogger;
  sourceRevision?: string | null;
  event: Extract<AuditEvent, 'artifact.created' | 'artifact.updated'>;
  eventPayload: Record<string, unknown>;
  commitDatabase: (prepared: PreparedBaselineUpdate) => void;
  /** Test-only crash injection at durable boundaries. */
  faultInjector?: (point: BaselineUpdateFaultPoint) => void;
}

export interface BaselineUpdateResult {
  idempotencyKey: string;
  sourceSha256: string;
  previousSha256: string | null;
  previousImagePath: string | null;
  recovered: boolean;
}

function baselineError(code: string, message: string, cause?: unknown): QairaError {
  return new QairaError({ code: `qaira.baseline_update.${code}`, message, cause });
}

function sha256(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function resolveImagePath(projectRoot: string, imagePath: string): string {
  return path.isAbsolute(imagePath)
    ? path.resolve(imagePath)
    : path.resolve(projectRoot, imagePath);
}

function recoveryDirectory(projectRoot: string): string {
  const directory = path.join(path.resolve(projectRoot), '.qaira', 'recovery', 'baseline-updates');
  mkdirSync(directory, { recursive: true });
  return directory;
}

function manifestPath(projectRoot: string, key: string): string {
  if (!/^qaira-baseline-v1:[0-9a-f]{64}$/u.test(key)) {
    throw baselineError(
      'unsafe_journal',
      'Baseline update journal has an invalid idempotency key.',
    );
  }
  return path.join(recoveryDirectory(projectRoot), `${key.slice(key.lastIndexOf(':') + 1)}.json`);
}

function atomicWrite(filePath: string, contents: Buffer | string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.tmp-${process.pid}`;
  try {
    writeFileSync(temporary, contents, { flag: 'wx' });
    renameSync(temporary, filePath);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function isPreparedBaselineUpdate(value: unknown): value is PreparedBaselineUpdate {
  if (typeof value !== 'object' || value === null) return false;
  const row = value as Record<string, unknown>;
  return (
    row['schemaVersion'] === BASELINE_UPDATE_SCHEMA_VERSION &&
    row['kind'] === 'qaira.baseline-update' &&
    typeof row['idempotencyKey'] === 'string' &&
    typeof row['workflowId'] === 'string' &&
    typeof row['baselineId'] === 'string' &&
    typeof row['sourceId'] === 'string' &&
    typeof row['sourceImagePath'] === 'string' &&
    typeof row['targetImagePath'] === 'string' &&
    typeof row['stagedImagePath'] === 'string' &&
    typeof row['sourceSha256'] === 'string' &&
    /^[0-9a-f]{64}$/u.test(row['sourceSha256']) &&
    (row['previousSha256'] === null ||
      (typeof row['previousSha256'] === 'string' &&
        /^[0-9a-f]{64}$/u.test(row['previousSha256']))) &&
    (typeof row['previousImagePath'] === 'string' || row['previousImagePath'] === null) &&
    (row['actor'] === 'human' || row['actor'] === 'system' || row['actor'] === 'agent') &&
    typeof row['reason'] === 'string' &&
    (typeof row['sourceRevision'] === 'string' || row['sourceRevision'] === null) &&
    typeof row['preparedAt'] === 'string'
  );
}

function stagedPath(projectRoot: string, prepared: PreparedBaselineUpdate): string {
  const digest = prepared.idempotencyKey.slice(prepared.idempotencyKey.lastIndexOf(':') + 1);
  const expected = path.join(recoveryDirectory(projectRoot), `${digest}.png`);
  const recorded = resolveImagePath(projectRoot, prepared.stagedImagePath);
  if (recorded !== expected) {
    throw baselineError(
      'unsafe_journal',
      'Baseline update journal points outside its expected recovery path.',
    );
  }
  return expected;
}

function readPrepared(filePath: string): PreparedBaselineUpdate | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(filePath, 'utf8'));
    return isPreparedBaselineUpdate(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function findPendingForTarget(opts: {
  projectRoot: string;
  baselineId: string;
  sourceId: string;
  targetImagePath: string;
}): PreparedBaselineUpdate | null {
  const directory = recoveryDirectory(opts.projectRoot);
  for (const name of readdirSync(directory).sort()) {
    if (!name.endsWith('.json')) continue;
    const prepared = readPrepared(path.join(directory, name));
    if (
      prepared?.baselineId === opts.baselineId &&
      prepared.sourceId === opts.sourceId &&
      path.resolve(prepared.targetImagePath) === path.resolve(opts.targetImagePath)
    ) {
      return prepared;
    }
  }
  return null;
}

function findCommitted(
  auditLogger: AuditLogger,
  idempotencyKey: string,
): Record<string, unknown> | null {
  const entries = auditLogger.listEntries();
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    const payload = entry.payload as Record<string, unknown>;
    if (
      (entry.event === 'artifact.created' || entry.event === 'artifact.updated') &&
      payload['kind'] === 'visual_baseline' &&
      payload['idempotencyKey'] === idempotencyKey
    ) {
      return payload;
    }
  }
  return null;
}

function cleanupPrepared(projectRoot: string, prepared: PreparedBaselineUpdate): void {
  rmSync(stagedPath(projectRoot, prepared), { force: true });
  rmSync(manifestPath(projectRoot, prepared.idempotencyKey), { force: true });
}

function verifyFile(filePath: string, expectedSha256: string, label: string): void {
  if (!existsSync(filePath)) {
    throw baselineError('reconciliation_required', `${label} is missing: ${filePath}`);
  }
  const actual = sha256(readFileSync(filePath));
  if (actual !== expectedSha256) {
    throw baselineError(
      'reconciliation_required',
      `${label} hash differs from the prepared baseline transaction; refusing to overwrite it.`,
    );
  }
}

/** Derive a stable, non-secret key for one exact baseline byte replacement. */
export function createBaselineUpdateKey(input: BaselineUpdateKeyInput): string {
  const digest = sha256(
    JSON.stringify([
      'qaira-baseline-update-v1',
      input.baselineId,
      input.sourceId,
      path.resolve(input.targetImagePath).replaceAll('\\', '/'),
      input.sourceSha256,
    ]),
  );
  return `qaira-baseline-v1:${digest}`;
}

/** Best-effort repository revision used in baseline lineage records. */
export function readSourceRevision(projectRoot: string): string | null {
  try {
    const result = spawnSync('git', ['rev-parse', 'HEAD'], {
      cwd: projectRoot,
      encoding: 'utf8',
      shell: false,
      timeout: 5_000,
    });
    const revision = typeof result.stdout === 'string' ? result.stdout.trim() : '';
    return result.status === 0 && /^[0-9a-f]{40}$/iu.test(revision) ? revision : null;
  } catch {
    return null;
  }
}

/** Remove journals whose database/audit commit completed before process cleanup. */
export function cleanupCommittedBaselineUpdates(
  projectRoot: string,
  auditLogger: AuditLogger,
): number {
  const root = path.resolve(projectRoot);
  const directory = recoveryDirectory(root);
  let cleaned = 0;
  for (const name of readdirSync(directory).sort()) {
    if (!name.endsWith('.json')) continue;
    const prepared = readPrepared(path.join(directory, name));
    if (prepared !== null && findCommitted(auditLogger, prepared.idempotencyKey) !== null) {
      cleanupPrepared(root, prepared);
      cleaned++;
    }
  }
  return cleaned;
}

/**
 * Replace baseline bytes through an immutable journal and commit the database mutation plus audit
 * checkpoint atomically. Re-entry completes a prepared write exactly once or replays its commit.
 */
export function executeBaselineUpdate(opts: ExecuteBaselineUpdateOptions): BaselineUpdateResult {
  const projectRoot = path.resolve(opts.projectRoot);
  const sourceAbsolute = resolveImagePath(projectRoot, opts.sourceImagePath);
  const targetAbsolute = resolveImagePath(projectRoot, opts.targetImagePath);
  let prepared = findPendingForTarget({
    projectRoot,
    baselineId: opts.baselineId,
    sourceId: opts.sourceId,
    targetImagePath: targetAbsolute,
  });
  const recovered = prepared !== null;

  if (prepared === null) {
    if (!existsSync(sourceAbsolute)) {
      throw baselineError('source_missing', `Baseline update source is missing: ${sourceAbsolute}`);
    }
    const sourceBytes = readFileSync(sourceAbsolute);
    if (sourceBytes.length === 0) {
      throw baselineError('source_empty', `Baseline update source is empty: ${sourceAbsolute}`);
    }
    const sourceSha256 = sha256(sourceBytes);
    const idempotencyKey = createBaselineUpdateKey({
      baselineId: opts.baselineId,
      sourceId: opts.sourceId,
      targetImagePath: targetAbsolute,
      sourceSha256,
    });
    const priorCommit = findCommitted(opts.auditLogger, idempotencyKey);
    if (priorCommit !== null) {
      return {
        idempotencyKey,
        sourceSha256,
        previousSha256:
          typeof priorCommit['previousSha256'] === 'string' ? priorCommit['previousSha256'] : null,
        previousImagePath:
          typeof priorCommit['previousImagePath'] === 'string'
            ? priorCommit['previousImagePath']
            : null,
        recovered: true,
      };
    }
    const digest = idempotencyKey.slice(idempotencyKey.lastIndexOf(':') + 1);
    const stagedAbsolute = path.join(recoveryDirectory(projectRoot), `${digest}.png`);
    let previousSha256: string | null = null;
    let previousImagePath: string | null = null;
    if (existsSync(targetAbsolute)) {
      const previousBytes = readFileSync(targetAbsolute);
      previousSha256 = sha256(previousBytes);
      const previousAbsolute = path.join(
        projectRoot,
        '.qaira',
        'baselines',
        '.history',
        opts.baselineId,
        `${previousSha256}.png`,
      );
      if (!existsSync(previousAbsolute)) atomicWrite(previousAbsolute, previousBytes);
      previousImagePath = path.relative(projectRoot, previousAbsolute).replaceAll('\\', '/');
    }
    if (!existsSync(stagedAbsolute)) atomicWrite(stagedAbsolute, sourceBytes);
    prepared = {
      schemaVersion: BASELINE_UPDATE_SCHEMA_VERSION,
      kind: 'qaira.baseline-update',
      idempotencyKey,
      workflowId: opts.workflowId,
      baselineId: opts.baselineId,
      sourceId: opts.sourceId,
      sourceImagePath: sourceAbsolute,
      targetImagePath: targetAbsolute,
      stagedImagePath: path.relative(projectRoot, stagedAbsolute).replaceAll('\\', '/'),
      sourceSha256,
      previousSha256,
      previousImagePath,
      actor: opts.actor,
      reason: opts.reason,
      sourceRevision: opts.sourceRevision ?? readSourceRevision(projectRoot),
      preparedAt: new Date().toISOString(),
    };
    atomicWrite(
      manifestPath(projectRoot, idempotencyKey),
      `${JSON.stringify(prepared, null, 2)}\n`,
    );
    opts.auditLogger.append({
      workflowId: prepared.workflowId,
      phase: 'EXECUTION',
      skillId: null,
      event: 'skill.completed',
      payload: {
        kind: 'baseline.update_prepared',
        idempotencyKey,
        baselineId: prepared.baselineId,
        sourceId: prepared.sourceId,
        sourceSha256,
        previousSha256,
        previousImagePath,
        actor: prepared.actor,
        reason: prepared.reason,
        sourceRevision: prepared.sourceRevision,
      },
      actor: prepared.actor,
    });
  }

  const committed = findCommitted(opts.auditLogger, prepared.idempotencyKey);
  if (committed !== null) {
    cleanupPrepared(projectRoot, prepared);
    return {
      idempotencyKey: prepared.idempotencyKey,
      sourceSha256: prepared.sourceSha256,
      previousSha256: prepared.previousSha256,
      previousImagePath: prepared.previousImagePath,
      recovered: true,
    };
  }

  opts.faultInjector?.('after_prepare');
  const stagedAbsolute = stagedPath(projectRoot, prepared);
  const preparedSourceAbsolute = resolveImagePath(projectRoot, prepared.sourceImagePath);
  if (existsSync(stagedAbsolute)) {
    verifyFile(stagedAbsolute, prepared.sourceSha256, 'Prepared baseline image');
  } else if (
    existsSync(targetAbsolute) &&
    sha256(readFileSync(targetAbsolute)) === prepared.sourceSha256
  ) {
    // The exact write completed before its staging file disappeared; the DB checkpoint can finish.
  } else if (existsSync(preparedSourceAbsolute)) {
    verifyFile(preparedSourceAbsolute, prepared.sourceSha256, 'Original baseline update source');
    atomicWrite(stagedAbsolute, readFileSync(preparedSourceAbsolute));
  } else {
    verifyFile(targetAbsolute, prepared.sourceSha256, 'Applied baseline image');
  }
  if (
    !existsSync(targetAbsolute) ||
    sha256(readFileSync(targetAbsolute)) !== prepared.sourceSha256
  ) {
    mkdirSync(path.dirname(targetAbsolute), { recursive: true });
    copyFileSync(stagedAbsolute, targetAbsolute);
  }
  verifyFile(targetAbsolute, prepared.sourceSha256, 'Applied baseline image');
  opts.faultInjector?.('after_apply');

  opts.storage.db.transaction(() => {
    opts.commitDatabase(prepared!);
    opts.auditLogger.append({
      workflowId: prepared!.workflowId,
      phase: 'EXECUTION',
      skillId: null,
      event: opts.event,
      payload: {
        kind: 'visual_baseline',
        ...opts.eventPayload,
        idempotencyKey: prepared!.idempotencyKey,
        sourceSha256: prepared!.sourceSha256,
        previousSha256: prepared!.previousSha256,
        previousImagePath: prepared!.previousImagePath,
        actor: prepared!.actor,
        reason: prepared!.reason,
        sourceRevision: prepared!.sourceRevision,
      },
      actor: prepared!.actor,
    });
  })();
  opts.faultInjector?.('after_commit');
  cleanupPrepared(projectRoot, prepared);
  return {
    idempotencyKey: prepared.idempotencyKey,
    sourceSha256: prepared.sourceSha256,
    previousSha256: prepared.previousSha256,
    previousImagePath: prepared.previousImagePath,
    recovered,
  };
}
