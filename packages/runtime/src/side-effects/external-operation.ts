import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { QairaError } from '@qaira/shared';
import type { AuditLogger } from '../audit/audit-logger.js';

export type DurableExternalOperationKind = 'artifact_upload' | 'remote_execution';
export type ExternalOperationFaultPoint = 'after_prepare' | 'after_dispatch' | 'after_commit';

export interface ExternalOperationReceipt {
  remoteId: string;
  url?: string;
}

export type ExternalOperationReconciliation =
  | { status: 'committed'; receipt: ExternalOperationReceipt }
  | { status: 'absent' }
  | { status: 'unknown'; detail?: string };

export interface ExternalOperationRequest {
  kind: DurableExternalOperationKind;
  idempotencyKey: string;
  workflowId: string;
  sourceId: string;
  destination: string;
  payloadPath: string;
  contentSha256: string;
  metadata: Readonly<Record<string, string | number | boolean | null>>;
}

export interface ExternalOperationAdapter {
  /** Dispatch must forward idempotencyKey to providers that support native deduplication. */
  dispatch(request: ExternalOperationRequest): Promise<ExternalOperationReceipt>;
  /** Read-only provider lookup. `absent` is the only result that permits another dispatch. */
  reconcile?(request: ExternalOperationRequest): Promise<ExternalOperationReconciliation>;
}

export interface DurableExternalOperationOptions {
  kind: DurableExternalOperationKind;
  projectRoot: string;
  workflowId: string;
  sourceId: string;
  destination: string;
  payloadPath: string;
  /** Non-secret provider context recorded in the audit journal. */
  metadata?: Readonly<Record<string, string | number | boolean | null>>;
  auditLogger: AuditLogger;
  adapter: ExternalOperationAdapter;
  /** Test-only interruption injection at durable boundaries. */
  faultInjector?: (point: ExternalOperationFaultPoint) => void;
}

export interface DurableExternalOperationResult {
  success: boolean;
  idempotencyKey: string;
  remoteId?: string;
  url?: string;
  recovered?: boolean;
  reconciliationRequired?: boolean;
  error?: string;
}

export class ExternalOperationPreDispatchError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ExternalOperationPreDispatchError';
  }
}

type JournalState =
  | { status: 'none' | 'retryable' }
  | { status: 'committed'; receipt: ExternalOperationReceipt }
  | { status: 'uncertain'; error?: string };

interface LocatedJournal {
  request: ExternalOperationRequest;
  state: JournalState;
}

function operationError(code: string, message: string, cause?: unknown): QairaError {
  return new QairaError({ code: `qaira.external_operation.${code}`, message, cause });
}

function sha256(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex');
}

function recoveryDirectory(projectRoot: string): string {
  const directory = path.join(
    path.resolve(projectRoot),
    '.qaira',
    'recovery',
    'external-operations',
  );
  mkdirSync(directory, { recursive: true });
  return directory;
}

function stagedPayloadPath(projectRoot: string, idempotencyKey: string): string {
  if (!/^qaira-external-v1:[0-9a-f]{64}$/u.test(idempotencyKey)) {
    throw operationError('unsafe_journal', 'External operation journal has an invalid key.');
  }
  return path.join(
    recoveryDirectory(projectRoot),
    `${idempotencyKey.slice(idempotencyKey.lastIndexOf(':') + 1)}.payload`,
  );
}

function writeImmutablePayload(filePath: string, bytes: Buffer): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.tmp-${process.pid}`;
  try {
    writeFileSync(temporary, bytes, { flag: 'wx' });
    renameSync(temporary, filePath);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function verifyPayload(filePath: string, expectedSha256: string): void {
  if (
    !existsSync(filePath) ||
    lstatSync(filePath).isSymbolicLink() ||
    !lstatSync(filePath).isFile() ||
    sha256(readFileSync(filePath)) !== expectedSha256
  ) {
    throw new ExternalOperationPreDispatchError(
      'Immutable external-operation payload is missing or does not match its prepared hash.',
    );
  }
}

function ensurePreparedPayload(
  opts: DurableExternalOperationOptions,
  request: ExternalOperationRequest,
): void {
  if (existsSync(request.payloadPath)) {
    verifyPayload(request.payloadPath, request.contentSha256);
    return;
  }
  try {
    const source = safePayload(opts.projectRoot, opts.payloadPath);
    if (source.contentSha256 !== request.contentSha256) {
      throw new Error('the source content changed after the operation was prepared');
    }
    writeImmutablePayload(request.payloadPath, source.bytes);
    verifyPayload(request.payloadPath, request.contentSha256);
  } catch (error) {
    throw new ExternalOperationPreDispatchError(
      `Cannot restore the immutable external-operation payload: ${(error as Error).message}`,
      { cause: error },
    );
  }
}

function safePayload(
  projectRoot: string,
  payloadPath: string,
): {
  absolute: string;
  relative: string;
  contentSha256: string;
  bytes: Buffer;
} {
  const root = realpathSync(path.resolve(projectRoot));
  const requested = path.isAbsolute(payloadPath)
    ? path.resolve(payloadPath)
    : path.resolve(root, payloadPath);
  if (!existsSync(requested)) {
    throw operationError('payload_missing', `External operation payload is missing: ${requested}`);
  }
  const absolute = realpathSync(requested);
  const relative = path.relative(root, absolute);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw operationError(
      'payload_outside_project',
      'External operation payload must be inside the project root.',
    );
  }
  if (!lstatSync(absolute).isFile()) {
    throw operationError('payload_not_file', 'External operation payload must be a regular file.');
  }
  const bytes = readFileSync(absolute);
  if (bytes.length === 0) {
    throw operationError('payload_empty', 'External operation payload must not be empty.');
  }
  return {
    absolute,
    relative: relative.replaceAll('\\', '/'),
    contentSha256: sha256(bytes),
    bytes,
  };
}

function redactReceiptUrl(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  try {
    const parsed = new URL(raw);
    parsed.username = '';
    parsed.password = '';
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  } catch {
    return undefined;
  }
}

function validateReceipt(receipt: ExternalOperationReceipt): ExternalOperationReceipt {
  if (typeof receipt.remoteId !== 'string' || receipt.remoteId.trim().length === 0) {
    throw operationError(
      'invalid_receipt',
      'Provider returned no remote operation identifier; the outcome is uncertain.',
    );
  }
  const clean: ExternalOperationReceipt = { remoteId: receipt.remoteId.trim() };
  const url = redactReceiptUrl(receipt.url);
  if (url !== undefined) clean.url = url;
  return clean;
}

function createRequest(opts: DurableExternalOperationOptions): ExternalOperationRequest {
  if (opts.destination.trim().length === 0) {
    throw operationError(
      'invalid_destination',
      'External operation destination must not be empty.',
    );
  }
  const payload = safePayload(opts.projectRoot, opts.payloadPath);
  const key = createExternalOperationKey({
    kind: opts.kind,
    workflowId: opts.workflowId,
    sourceId: opts.sourceId,
    destination: opts.destination,
    contentSha256: payload.contentSha256,
  });
  const staged = stagedPayloadPath(opts.projectRoot, key);
  if (existsSync(staged)) verifyPayload(staged, payload.contentSha256);
  else writeImmutablePayload(staged, payload.bytes);
  return {
    kind: opts.kind,
    idempotencyKey: key,
    workflowId: opts.workflowId,
    sourceId: opts.sourceId,
    destination: opts.destination,
    payloadPath: staged,
    contentSha256: payload.contentSha256,
    metadata: opts.metadata ?? {},
  };
}

function metadataFrom(value: unknown): ExternalOperationRequest['metadata'] {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const entries = Object.entries(value as Record<string, unknown>);
  if (
    entries.some(
      ([, item]) =>
        item !== null &&
        typeof item !== 'string' &&
        typeof item !== 'number' &&
        typeof item !== 'boolean',
    )
  ) {
    throw operationError('unsafe_journal', 'External operation metadata is invalid.');
  }
  return Object.fromEntries(entries) as ExternalOperationRequest['metadata'];
}

function locateJournal(opts: DurableExternalOperationOptions): LocatedJournal | null {
  const destinationHash = sha256(opts.destination);
  const entries = opts.auditLogger.listEntries({ workflowId: opts.workflowId });
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index]!;
    const payload = entry.payload as Record<string, unknown>;
    const kind = payload['kind'];
    if (
      payload['sourceId'] !== opts.sourceId ||
      payload['destinationHash'] !== destinationHash ||
      (kind !== `${opts.kind}.prepared` &&
        kind !== `${opts.kind}.failed` &&
        kind !== `${opts.kind}.committed`)
    ) {
      continue;
    }
    const idempotencyKey = payload['idempotencyKey'];
    const contentSha256 = payload['contentSha256'];
    if (
      typeof idempotencyKey !== 'string' ||
      !/^qaira-external-v1:[0-9a-f]{64}$/u.test(idempotencyKey) ||
      typeof contentSha256 !== 'string' ||
      !/^[0-9a-f]{64}$/u.test(contentSha256)
    ) {
      throw operationError('unsafe_journal', 'External operation journal is malformed.');
    }
    const request: ExternalOperationRequest = {
      kind: opts.kind,
      idempotencyKey,
      workflowId: opts.workflowId,
      sourceId: opts.sourceId,
      destination: opts.destination,
      payloadPath: stagedPayloadPath(opts.projectRoot, idempotencyKey),
      contentSha256,
      metadata: metadataFrom(payload['metadata']),
    };
    if (kind === `${opts.kind}.committed`) {
      const requestedPayloadPath = path.isAbsolute(opts.payloadPath)
        ? path.resolve(opts.payloadPath)
        : path.resolve(opts.projectRoot, opts.payloadPath);
      if (
        existsSync(requestedPayloadPath) &&
        safePayload(opts.projectRoot, opts.payloadPath).contentSha256 !== contentSha256
      ) {
        // The caller is submitting a new payload under the same logical source identity. Do not
        // replay an older receipt; its deterministic key intentionally binds different bytes.
        return null;
      }
      const remoteId = payload['remoteId'];
      if (typeof remoteId !== 'string' || remoteId.length === 0) {
        return {
          request,
          state: {
            status: 'uncertain',
            error: 'Committed receipt is missing its remote identifier.',
          },
        };
      }
      const receipt: ExternalOperationReceipt = { remoteId };
      if (typeof payload['url'] === 'string') receipt.url = payload['url'];
      return { request, state: { status: 'committed', receipt } };
    }
    if (kind === `${opts.kind}.failed`) {
      if (payload['retryable'] === true) return { request, state: { status: 'retryable' } };
      return {
        request,
        state: {
          status: 'uncertain',
          ...(typeof payload['error'] === 'string' ? { error: payload['error'] } : {}),
        },
      };
    }
    return { request, state: { status: 'uncertain' } };
  }
  return null;
}

function appendPrepared(opts: DurableExternalOperationOptions, request: ExternalOperationRequest) {
  const projectRoot = path.resolve(opts.projectRoot);
  const sourcePayloadPath = path.isAbsolute(opts.payloadPath)
    ? path.resolve(opts.payloadPath)
    : path.resolve(projectRoot, opts.payloadPath);
  opts.auditLogger.append({
    workflowId: request.workflowId,
    phase: 'EXECUTION',
    skillId: null,
    event: 'skill.completed',
    payload: {
      kind: `${request.kind}.prepared`,
      idempotencyKey: request.idempotencyKey,
      sourceId: request.sourceId,
      destinationHash: sha256(request.destination),
      sourcePayloadPath: path.relative(projectRoot, sourcePayloadPath).replaceAll('\\', '/'),
      stagedPayloadPath: path.relative(projectRoot, request.payloadPath).replaceAll('\\', '/'),
      contentSha256: request.contentSha256,
      metadata: request.metadata,
    },
    actor: 'system',
  });
}

function appendCommitted(
  opts: DurableExternalOperationOptions,
  request: ExternalOperationRequest,
  receipt: ExternalOperationReceipt,
) {
  opts.auditLogger.append({
    workflowId: request.workflowId,
    phase: 'EXECUTION',
    skillId: null,
    event: request.kind === 'artifact_upload' ? 'artifact.created' : 'execution.started',
    payload: {
      kind: `${request.kind}.committed`,
      idempotencyKey: request.idempotencyKey,
      sourceId: request.sourceId,
      destinationHash: sha256(request.destination),
      contentSha256: request.contentSha256,
      metadata: request.metadata,
      remoteId: receipt.remoteId,
      ...(receipt.url !== undefined ? { url: receipt.url } : {}),
    },
    actor: 'system',
  });
}

function appendFailed(
  opts: DurableExternalOperationOptions,
  request: ExternalOperationRequest,
  error: string,
  retryable: boolean,
) {
  opts.auditLogger.append({
    workflowId: request.workflowId,
    phase: 'EXECUTION',
    skillId: null,
    event: 'execution.failed',
    payload: {
      kind: `${request.kind}.failed`,
      idempotencyKey: request.idempotencyKey,
      sourceId: request.sourceId,
      destinationHash: sha256(request.destination),
      contentSha256: request.contentSha256,
      metadata: request.metadata,
      retryable,
      reconciliationRequired: !retryable,
      error,
    },
    actor: 'system',
  });
}

function toSuccess(
  request: ExternalOperationRequest,
  receipt: ExternalOperationReceipt,
  recovered: boolean,
): DurableExternalOperationResult {
  return {
    success: true,
    idempotencyKey: request.idempotencyKey,
    remoteId: receipt.remoteId,
    ...(receipt.url !== undefined ? { url: receipt.url } : {}),
    ...(recovered ? { recovered: true } : {}),
  };
}

function uncertainResult(request: ExternalOperationRequest, error: string, recovered = false) {
  return {
    success: false,
    idempotencyKey: request.idempotencyKey,
    reconciliationRequired: true,
    error,
    ...(recovered ? { recovered: true } : {}),
  } satisfies DurableExternalOperationResult;
}

/** Stable key for one exact payload, workflow source, operation type, and destination. */
export function createExternalOperationKey(input: {
  kind: DurableExternalOperationKind;
  workflowId: string;
  sourceId: string;
  destination: string;
  contentSha256: string;
}): string {
  const digest = sha256(
    JSON.stringify([
      'qaira-external-operation-v1',
      input.kind,
      input.workflowId,
      input.sourceId,
      sha256(input.destination),
      input.contentSha256,
    ]),
  );
  return `qaira-external-v1:${digest}`;
}

/**
 * Coordinate an upload or remote-execution submission without automatically duplicating an
 * uncertain dispatch. Prepared operations use the adapter's read-only reconciliation before the
 * only safe retry case (`absent`); without such proof, operator reconciliation is required.
 */
export async function executeDurableExternalOperation(
  opts: DurableExternalOperationOptions,
): Promise<DurableExternalOperationResult> {
  const located = locateJournal(opts);
  const request = located?.request ?? createRequest(opts);
  const state = located?.state ?? ({ status: 'none' } satisfies JournalState);
  if (state.status === 'committed') {
    rmSync(request.payloadPath, { force: true });
    return toSuccess(request, state.receipt, true);
  }

  if (state.status === 'uncertain') {
    if (opts.adapter.reconcile === undefined) {
      return uncertainResult(
        request,
        state.error ??
          'The prior external operation may have succeeded; the adapter cannot reconcile it.',
        true,
      );
    }
    let reconciled: ExternalOperationReconciliation;
    try {
      reconciled = await opts.adapter.reconcile(request);
    } catch (error) {
      return uncertainResult(
        request,
        `Provider reconciliation failed: ${(error as Error).message}`,
        true,
      );
    }
    if (reconciled.status === 'committed') {
      try {
        const receipt = validateReceipt(reconciled.receipt);
        appendCommitted(opts, request, receipt);
        rmSync(request.payloadPath, { force: true });
        return toSuccess(request, receipt, true);
      } catch (error) {
        return uncertainResult(
          request,
          `Provider reconciliation returned an invalid receipt: ${(error as Error).message}`,
          true,
        );
      }
    }
    if (reconciled.status === 'unknown') {
      return uncertainResult(
        request,
        reconciled.detail ?? 'The provider could not determine the prior operation outcome.',
        true,
      );
    }
    // `absent` proves the prepared request did not create a remote side effect.
  }

  if (state.status === 'none') appendPrepared(opts, request);
  opts.faultInjector?.('after_prepare');
  let receipt: ExternalOperationReceipt;
  try {
    ensurePreparedPayload(opts, request);
    receipt = validateReceipt(await opts.adapter.dispatch(request));
    opts.faultInjector?.('after_dispatch');
  } catch (error) {
    const retryable = error instanceof ExternalOperationPreDispatchError;
    const message = (error as Error).message ?? String(error);
    appendFailed(opts, request, message, retryable);
    return retryable
      ? { success: false, idempotencyKey: request.idempotencyKey, error: message }
      : uncertainResult(request, message);
  }
  appendCommitted(opts, request, receipt);
  opts.faultInjector?.('after_commit');
  rmSync(request.payloadPath, { force: true });
  return toSuccess(request, receipt, false);
}

export function uploadArtifactCrashSafe(
  opts: Omit<DurableExternalOperationOptions, 'kind' | 'sourceId'> & { artifactId: string },
): Promise<DurableExternalOperationResult> {
  return executeDurableExternalOperation({
    ...opts,
    kind: 'artifact_upload',
    sourceId: opts.artifactId,
  });
}

export function submitRemoteExecutionCrashSafe(
  opts: Omit<DurableExternalOperationOptions, 'kind' | 'sourceId'> & {
    executionBundleId: string;
  },
): Promise<DurableExternalOperationResult> {
  return executeDurableExternalOperation({
    ...opts,
    kind: 'remote_execution',
    sourceId: opts.executionBundleId,
  });
}
