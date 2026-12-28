/**
 * Seal finished workflows' artifact manifests from the CLI (v0.6 signed
 * artifact manifest preview). Every command ends in `finishCommand`, so a
 * workflow is sealed once, by whichever command finished it.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { AuditLogger, sealWorkflowManifest, Storage, type ReviewSigning } from '@qaira/runtime';
import { loadCommandConfig, type ConfigSelection } from './config-loader.js';

export type ManifestSigning = {
  enabled: boolean;
  privateKey?: string;
  publicKey?: string;
  keyId?: string;
};

function env(name: string): string | undefined {
  const value = process.env[name];
  return value !== undefined && value.trim().length > 0 ? value : undefined;
}

/** The evidence-signing settings manifests use (keys come from environment variables). */
export function manifestSigning(cwd: string, selection?: ConfigSelection): ManifestSigning {
  try {
    const signing = loadCommandConfig(cwd, selection).evidence.signing;
    const privateKey = env(signing.privateKeyEnv);
    const publicKey = env(signing.publicKeyEnv);
    return {
      enabled: signing.enabled,
      ...(privateKey !== undefined ? { privateKey } : {}),
      ...(publicKey !== undefined ? { publicKey } : {}),
      ...(signing.keyId !== undefined ? { keyId: signing.keyId } : {}),
    };
  } catch {
    return { enabled: false };
  }
}

/** The evidence key review decisions are signed with, when signing is enabled and set. */
export function reviewSigner(cwd: string, selection?: ConfigSelection): ReviewSigning | undefined {
  const signing = manifestSigning(cwd, selection);
  if (!signing.enabled || signing.privateKey === undefined) return undefined;
  return {
    privateKey: signing.privateKey,
    ...(signing.keyId !== undefined ? { keyId: signing.keyId } : {}),
  };
}

/**
 * Seal `workflowId`'s manifest when it has finished and is not sealed yet.
 * Best effort: a sealing problem is reported on stderr and never changes the
 * command's outcome (`history --verify` reports unsealed or broken ones).
 */
export function sealFinishedWorkflow(
  cwd: string,
  workflowId: string,
  selection?: ConfigSelection,
): void {
  const dbPath = path.join(cwd, '.qaira', 'workflows.db');
  if (!existsSync(dbPath)) return;
  let storage: Storage | undefined;
  try {
    storage = Storage.open(dbPath, { skipMigrations: true });
    const signing = manifestSigning(cwd, selection);
    sealWorkflowManifest({
      storage,
      auditLogger: new AuditLogger(storage.db),
      projectRoot: cwd,
      workflowId,
      ...(signing.enabled && signing.privateKey !== undefined
        ? {
            signing: {
              privateKey: signing.privateKey,
              ...(signing.keyId !== undefined ? { keyId: signing.keyId } : {}),
            },
          }
        : {}),
    });
  } catch (err) {
    process.stderr.write(
      `[qaira] could not seal the artifact manifest for ${workflowId}: ${(err as Error).message}\n`,
    );
  } finally {
    storage?.close();
  }
}
