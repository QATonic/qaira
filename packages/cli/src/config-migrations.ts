import {
  constants,
  copyFileSync,
  existsSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { isMap, parseDocument, visit } from 'yaml';

import { QairaConfig } from '@qaira/shared';

export const CURRENT_CONFIG_VERSION = QairaConfig.shape.version.value;

const LEGACY_TEST_KEYS = [
  'framework',
  'testDir',
  'locatorPreference',
  'pomMode',
  'domainSensitivity',
  'testIdAttribute',
  'groundLocators',
  'groundCaptureTimeoutMs',
] as const;

export interface ConfigMigrationOperation {
  id: string;
  action: 'move' | 'remove-conflict' | 'remove' | 'set-version';
  fromPath?: string;
  toPath: string;
  detail: string;
}

export interface ConfigMigrationPlan {
  sourceVersion: number;
  targetVersion: number;
  changed: boolean;
  operations: ConfigMigrationOperation[];
  /** Internal serialized result. Command output deliberately omits config values. */
  migratedText: string;
}

export interface AppliedConfigMigration extends ConfigMigrationPlan {
  configPath: string;
  backupPath?: string;
}

export class ConfigMigrationError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'ConfigMigrationError';
  }
}

/**
 * Build a deterministic, non-mutating migration plan for one YAML config.
 *
 * Missing versions are treated as the pre-versioned v0 format. The v0 -> v1
 * migration introduces `version: 1`; deprecated testing paths are normalized
 * for both pre-versioned and existing v1 files so compatibility aliases can be
 * removed from disk without changing the value used at runtime.
 */
export function planConfigMigration(text: string): ConfigMigrationPlan {
  const document = parseDocument(text, { uniqueKeys: true });
  if (document.errors.length > 0) {
    throw new ConfigMigrationError(
      'qaira.config.migration_parse_failed',
      `configuration is not valid YAML: ${document.errors[0]!.message}`,
    );
  }

  const raw = document.toJS() as unknown;
  if (!isObject(raw)) {
    throw new ConfigMigrationError(
      'qaira.config.migration_invalid_root',
      'configuration must be a YAML object before it can be migrated.',
    );
  }
  const originalComments = collectComments(document);

  const sourceVersion = readSourceVersion(raw['version']);
  if (sourceVersion > CURRENT_CONFIG_VERSION) {
    throw new ConfigMigrationError(
      'qaira.config.migration_future_version',
      `configuration version ${sourceVersion} is newer than supported version ${CURRENT_CONFIG_VERSION}; upgrade Qaira instead of rewriting the file.`,
    );
  }
  if (sourceVersion !== 0 && sourceVersion !== CURRENT_CONFIG_VERSION) {
    throw new ConfigMigrationError(
      'qaira.config.migration_unsupported_version',
      `configuration version ${sourceVersion} has no forward migration to version ${CURRENT_CONFIG_VERSION}.`,
    );
  }

  const operations: ConfigMigrationOperation[] = [];
  try {
    migratePath(document, ['paths', 'testDir'], ['testing', 'testDir'], operations);
    for (const key of LEGACY_TEST_KEYS) {
      migratePath(document, ['test', key], ['testing', key], operations);
    }
    deleteEmptyMapping(document, ['paths']);
    deleteEmptyMapping(document, ['test']);

    // `telemetry` was removed (defect 9f); older `qaira init` wrote it into
    // every config. Qaira never read it, so deleting it changes nothing at runtime.
    if (document.hasIn(['telemetry'])) {
      document.deleteIn(['telemetry']);
      operations.push({
        id: 'config.v1.telemetry-removed',
        action: 'remove',
        toPath: 'telemetry',
        detail: 'Remove the unused telemetry block (Qaira sends no telemetry).',
      });
    }

    if (sourceVersion === 0) {
      document.setIn(['version'], CURRENT_CONFIG_VERSION);
      operations.push({
        id: 'config.v0-to-v1.version',
        action: 'set-version',
        toPath: 'version',
        detail: `Set the explicit configuration schema version to ${CURRENT_CONFIG_VERSION}.`,
      });
    }
  } catch (error) {
    throw new ConfigMigrationError(
      'qaira.config.migration_invalid_result',
      `configuration structure cannot be migrated safely: ${(error as Error).message}`,
    );
  }

  const migrated = document.toJS() as unknown;
  const validation = QairaConfig.safeParse(migrated);
  if (!validation.success) {
    const first = validation.error.issues[0];
    throw new ConfigMigrationError(
      'qaira.config.migration_invalid_result',
      `migration preview is not schema-valid at ${first?.path.join('.') || '<root>'}: ${first?.message ?? 'unknown validation error'}`,
    );
  }
  preserveOrphanedComments(document, originalComments);

  return {
    sourceVersion,
    targetVersion: CURRENT_CONFIG_VERSION,
    changed: operations.length > 0,
    operations,
    migratedText: document.toString(),
  };
}

function collectComments(document: ReturnType<typeof parseDocument>): string[] {
  const comments: string[] = [];
  visit(document, (_key, node) => {
    const commentNode = node as { commentBefore?: string | null; comment?: string | null };
    if (commentNode.commentBefore) comments.push(commentNode.commentBefore);
    if (commentNode.comment) comments.push(commentNode.comment);
  });
  return comments;
}

function preserveOrphanedComments(
  document: ReturnType<typeof parseDocument>,
  originalComments: string[],
): void {
  const remaining = new Set(collectComments(document));
  const orphaned = originalComments.filter((comment) => !remaining.has(comment));
  if (orphaned.length === 0) return;
  document.commentBefore = [document.commentBefore, ...orphaned].filter(Boolean).join('\n');
}

/** Apply a previously previewable migration with a same-directory backup. */
export function applyConfigMigration(configPath: string): AppliedConfigMigration {
  const absolutePath = path.resolve(configPath);
  const original = readFileSync(absolutePath, 'utf-8');
  const plan = planConfigMigration(original);
  if (!plan.changed) return { ...plan, configPath: absolutePath };

  const backupPath = nextBackupPath(absolutePath);
  const tempPath = `${absolutePath}.tmp-${process.pid}-${randomUUID()}`;
  const mode = statSync(absolutePath).mode;
  copyFileSync(absolutePath, backupPath, constants.COPYFILE_EXCL);
  try {
    writeFileSync(tempPath, plan.migratedText, { encoding: 'utf-8', flag: 'wx', mode });
    renameSync(tempPath, absolutePath);
  } catch (error) {
    rmSync(tempPath, { force: true });
    throw error;
  }
  return { ...plan, configPath: absolutePath, backupPath };
}

function migratePath(
  document: ReturnType<typeof parseDocument>,
  from: string[],
  to: string[],
  operations: ConfigMigrationOperation[],
): void {
  const value = document.getIn(from);
  if (value === undefined) return;
  const fromPath = from.join('.');
  const toPath = to.join('.');
  const conflict = document.getIn(to) !== undefined;
  if (!conflict) document.setIn(to, value);
  document.deleteIn(from);
  operations.push({
    id: `config.v1.deprecated.${fromPath}`,
    action: conflict ? 'remove-conflict' : 'move',
    fromPath,
    toPath,
    detail: conflict
      ? `Remove deprecated ${fromPath}; preserve the existing ${toPath} value.`
      : `Move deprecated ${fromPath} to ${toPath}.`,
  });
}

function deleteEmptyMapping(document: ReturnType<typeof parseDocument>, keyPath: string[]): void {
  const node = document.getIn(keyPath, true);
  if (isMap(node) && node.items.length === 0) document.deleteIn(keyPath);
}

function readSourceVersion(value: unknown): number {
  if (value === undefined) return 0;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new ConfigMigrationError(
      'qaira.config.migration_invalid_version',
      'configuration version must be a non-negative integer.',
    );
  }
  return value;
}

function nextBackupPath(configPath: string): string {
  const base = `${configPath}.bak`;
  if (!existsSync(base)) return base;
  for (let index = 1; index < 10_000; index++) {
    const candidate = `${base}.${index}`;
    if (!existsSync(candidate)) return candidate;
  }
  throw new ConfigMigrationError(
    'qaira.config.migration_backup_unavailable',
    `could not allocate a backup path next to ${configPath}.`,
  );
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
