import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  exportEvidenceBundle,
  importEvidenceBundle,
  packEvidenceBundle,
  Storage,
  verifyEvidenceBundle,
  type ExportEvidenceBundleResult,
  type ImportEvidenceBundleResult,
  type PackEvidenceBundleResult,
  type VerifyEvidenceBundleResult,
} from '@qaira/runtime';
import { isQairaShaped } from '@qaira/shared';
import { loadCommandConfig, type ConfigSelection } from '../config-loader.js';
import { ExitCode } from '../exit-codes.js';

export type EvidenceVerb = 'export' | 'import' | 'pack' | 'verify';

export interface EvidenceCommandOptions {
  verb: EvidenceVerb;
  cwd?: string;
  workflowId?: string;
  outputDir?: string;
  bundleDir?: string;
  archivePath?: string;
  json?: boolean;
  quiet?: boolean;
  storage?: Storage;
  /** Shared layered-configuration selectors supplied by the CLI. */
  configSelection?: ConfigSelection;
}

export interface EvidenceCommandResult {
  exitCode: ExitCode;
  exported?: ExportEvidenceBundleResult;
  imported?: ImportEvidenceBundleResult;
  packed?: PackEvidenceBundleResult;
  verified?: VerifyEvidenceBundleResult;
  error?: { code: string; message: string };
}

interface EvidenceSigningPolicy {
  enabled: boolean;
  privateKey?: string;
  publicKey?: string;
  keyId?: string;
  privateKeyEnv: string;
  publicKeyEnv: string;
}

function readNonBlankEnv(name: string): string | undefined {
  const value = process.env[name];
  return value !== undefined && value.trim().length > 0 ? value : undefined;
}

function loadEvidenceSigningPolicy(
  cwd: string,
  configSelection: ConfigSelection | undefined,
): EvidenceSigningPolicy {
  const config = loadCommandConfig(cwd, configSelection);
  const signing = config.evidence.signing;
  const privateKey = readNonBlankEnv(signing.privateKeyEnv);
  const publicKey = readNonBlankEnv(signing.publicKeyEnv);
  return {
    enabled: signing.enabled,
    privateKeyEnv: signing.privateKeyEnv,
    publicKeyEnv: signing.publicKeyEnv,
    ...(signing.keyId === undefined ? {} : { keyId: signing.keyId }),
    ...(privateKey === undefined ? {} : { privateKey }),
    ...(publicKey === undefined ? {} : { publicKey }),
  };
}

function signingPolicyError(error: unknown): EvidenceCommandResult {
  return {
    exitCode: ExitCode.USER_ERROR,
    error: {
      code: isQairaShaped(error) ? error.code : 'qaira.evidence.signing_config_invalid',
      message: error instanceof Error ? error.message : String(error),
    },
  };
}

export async function runEvidence(opts: EvidenceCommandOptions): Promise<EvidenceCommandResult> {
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  let signingPolicy: EvidenceSigningPolicy;
  try {
    signingPolicy = loadEvidenceSigningPolicy(cwd, opts.configSelection);
  } catch (error) {
    return signingPolicyError(error);
  }
  if (opts.verb === 'pack') {
    if (opts.bundleDir === undefined || opts.archivePath === undefined) {
      return {
        exitCode: ExitCode.USER_ERROR,
        error: {
          code: 'qaira.evidence.path_required',
          message: 'Evidence bundle and archive output paths are required.',
        },
      };
    }
    try {
      const packed = packEvidenceBundle(
        path.resolve(cwd, opts.bundleDir),
        path.resolve(cwd, opts.archivePath),
        {
          ...(signingPolicy.publicKey === undefined ? {} : { publicKey: signingPolicy.publicKey }),
          requireSignature: signingPolicy.enabled,
        },
      );
      if (!opts.quiet) {
        process.stdout.write(
          opts.json === true
            ? JSON.stringify({ event: 'evidence.packed', ...packed }) + '\n'
            : `✓ Evidence packed: ${path.relative(cwd, packed.archivePath)} (${packed.fileCount} files)\n`,
        );
      }
      return { exitCode: ExitCode.SUCCESS, packed };
    } catch (error) {
      return {
        exitCode: ExitCode.USER_ERROR,
        error: {
          code: isQairaShaped(error) ? error.code : 'qaira.evidence.pack_failed',
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  if (opts.verb === 'import') {
    if (opts.archivePath === undefined || opts.outputDir === undefined) {
      return {
        exitCode: ExitCode.USER_ERROR,
        error: {
          code: 'qaira.evidence.path_required',
          message: 'Evidence archive and import output paths are required.',
        },
      };
    }
    try {
      const imported = importEvidenceBundle(
        path.resolve(cwd, opts.archivePath),
        path.resolve(cwd, opts.outputDir),
        {
          ...(signingPolicy.publicKey === undefined ? {} : { publicKey: signingPolicy.publicKey }),
          requireSignature: signingPolicy.enabled,
        },
      );
      if (!opts.quiet) {
        process.stdout.write(
          opts.json === true
            ? JSON.stringify({
                event: 'evidence.imported',
                outputDir: imported.outputDir,
                ...imported.verified,
              }) + '\n'
            : `✓ Evidence imported and verified: ${path.relative(cwd, imported.outputDir)} (${imported.verified.fileCount} files)\n`,
        );
      }
      return { exitCode: ExitCode.SUCCESS, imported };
    } catch (error) {
      return {
        exitCode: ExitCode.USER_ERROR,
        error: {
          code: isQairaShaped(error) ? error.code : 'qaira.evidence.import_failed',
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  if (opts.verb === 'verify') {
    if (opts.bundleDir === undefined) {
      return {
        exitCode: ExitCode.USER_ERROR,
        error: {
          code: 'qaira.evidence.path_required',
          message: 'Evidence bundle path is required.',
        },
      };
    }
    try {
      const verified = verifyEvidenceBundle(path.resolve(cwd, opts.bundleDir), {
        ...(signingPolicy.publicKey === undefined ? {} : { publicKey: signingPolicy.publicKey }),
        requireSignature: signingPolicy.enabled,
      });
      if (!opts.quiet) {
        process.stdout.write(
          opts.json === true
            ? JSON.stringify({ event: 'evidence.verified', ...verified }) + '\n'
            : `✓ Evidence verified: ${verified.workflowId} (${verified.fileCount} files, ${verified.auditEntryCount} audit entries${verified.signatureKeyId === undefined ? '' : `, signed by ${verified.signatureKeyId}`})\n`,
        );
      }
      return { exitCode: ExitCode.SUCCESS, verified };
    } catch (error) {
      return {
        exitCode: ExitCode.USER_ERROR,
        error: {
          code: isQairaShaped(error) ? error.code : 'qaira.evidence.invalid_bundle',
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  if (opts.workflowId === undefined) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: { code: 'qaira.evidence.workflow_required', message: 'Workflow id is required.' },
    };
  }
  const qairaDir = path.join(cwd, '.qaira');
  if (!existsSync(qairaDir) && opts.storage === undefined) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: 'qaira.evidence.not_initialized',
        message: `${cwd} is not a Qaira project — run \`qaira init\` first.`,
      },
    };
  }

  const ownsStorage = opts.storage === undefined;
  const storage = opts.storage ?? Storage.open(path.join(qairaDir, 'workflows.db'));
  try {
    if (signingPolicy.enabled && signingPolicy.privateKey === undefined) {
      return {
        exitCode: ExitCode.USER_ERROR,
        error: {
          code: 'qaira.evidence.signing_private_key_missing',
          message: `Evidence signing is enabled, but ${signingPolicy.privateKeyEnv} is not set to an Ed25519 private key.`,
        },
      };
    }
    const outputDir = path.resolve(
      cwd,
      opts.outputDir ?? path.join('.qaira', 'evidence', opts.workflowId),
    );
    const exported = exportEvidenceBundle({
      projectRoot: cwd,
      outputDir,
      workflowId: opts.workflowId,
      storage,
      ...(signingPolicy.enabled && signingPolicy.privateKey !== undefined
        ? {
            signing: {
              privateKey: signingPolicy.privateKey,
              ...(signingPolicy.keyId === undefined ? {} : { keyId: signingPolicy.keyId }),
            },
          }
        : {}),
    });
    if (!opts.quiet) {
      process.stdout.write(
        opts.json === true
          ? JSON.stringify({
              event: 'evidence.exported',
              workflowId: opts.workflowId,
              outputDir: exported.outputDir,
              manifestSha256: exported.manifestSha256,
              fileCount: exported.manifest.files.length,
              signed: exported.manifest.signature !== undefined,
              ...(exported.manifest.signature === undefined
                ? {}
                : { signatureKeyId: exported.manifest.signature.keyId }),
            }) + '\n'
          : `✓ Evidence exported: ${path.relative(cwd, exported.outputDir)} (${exported.manifest.files.length} files${exported.manifest.signature === undefined ? '' : `, signed by ${exported.manifest.signature.keyId}`})\n`,
      );
    }
    return { exitCode: ExitCode.SUCCESS, exported };
  } catch (error) {
    return {
      exitCode: ExitCode.USER_ERROR,
      error: {
        code: isQairaShaped(error) ? error.code : 'qaira.evidence.export_failed',
        message: error instanceof Error ? error.message : String(error),
      },
    };
  } finally {
    if (ownsStorage) storage.close();
  }
}
