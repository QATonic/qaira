import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ulid } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import {
  createExternalOperationKey,
  ExternalOperationPreDispatchError,
  submitRemoteExecutionCrashSafe,
  uploadArtifactCrashSafe,
  type ExternalOperationAdapter,
  type ExternalOperationRequest,
} from '../../../src/side-effects/external-operation.js';
import { Storage } from '../../../src/storage/db.js';

let cwd: string;
let storage: Storage;
let auditLogger: AuditLogger;
let workflowId: string;
let payloadPath: string;

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'qaira-external-operation-'));
  mkdirSync(path.join(cwd, '.qaira', 'artifacts'), { recursive: true });
  payloadPath = path.join(cwd, '.qaira', 'artifacts', 'evidence.zip');
  writeFileSync(payloadPath, 'IMMUTABLE-EVIDENCE');
  storage = Storage.open(':memory:');
  auditLogger = new AuditLogger(storage.db);
  workflowId = ulid();
  const now = '2026-09-08T00:00:00.000Z';
  storage.db
    .prepare(
      `INSERT INTO workflows
        (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'run', '{}', 'execution', 'TRUST', 'running', ?, ?)`,
    )
    .run(workflowId, now, now);
});

afterEach(() => {
  storage.close();
  rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function upload(adapter: ExternalOperationAdapter, extra: Record<string, unknown> = {}) {
  return uploadArtifactCrashSafe({
    projectRoot: cwd,
    workflowId,
    artifactId: 'evidence-bundle-1',
    destination: 'evidence-store:team-a',
    payloadPath,
    metadata: { artifactType: 'EvidenceBundle', signed: false },
    auditLogger,
    adapter,
    ...extra,
  });
}

function keyedAudit() {
  return auditLogger.listEntries({ workflowId }).filter((entry) => {
    const payload = entry.payload as Record<string, unknown>;
    return typeof payload['idempotencyKey'] === 'string';
  });
}

describe('durable external operations', () => {
  it('uploads once, redacts the receipt URL, and replays after the source is removed', async () => {
    let stagedPath = '';
    const adapter: ExternalOperationAdapter = {
      dispatch: vi.fn(async (request) => {
        stagedPath = request.payloadPath;
        expect(readFileSync(request.payloadPath, 'utf8')).toBe('IMMUTABLE-EVIDENCE');
        return {
          remoteId: 'upload-42',
          url: 'https://user:secret@example.test/files/42?token=hidden#fragment',
        };
      }),
    };

    const first = await upload(adapter);
    rmSync(payloadPath);
    const replayed = await upload(adapter);

    expect(first).toMatchObject({
      success: true,
      remoteId: 'upload-42',
      url: 'https://example.test/files/42',
    });
    expect(replayed).toMatchObject({ success: true, remoteId: 'upload-42', recovered: true });
    expect(adapter.dispatch).toHaveBeenCalledTimes(1);
    expect(existsSync(stagedPath)).toBe(false);
    expect(keyedAudit().map((entry) => (entry.payload as Record<string, unknown>)['kind'])).toEqual(
      ['artifact_upload.prepared', 'artifact_upload.committed'],
    );
  });

  it('submits an immutable remote execution bundle with a distinct operation key', async () => {
    const requests: ExternalOperationRequest[] = [];
    let dispatchedBytes = '';
    const adapter: ExternalOperationAdapter = {
      dispatch: async (request) => {
        requests.push(request);
        dispatchedBytes = readFileSync(request.payloadPath, 'utf8');
        return { remoteId: 'run-7' };
      },
    };

    const result = await submitRemoteExecutionCrashSafe({
      projectRoot: cwd,
      workflowId,
      executionBundleId: 'execution-bundle-1',
      destination: 'worker-pool:chromium',
      payloadPath,
      auditLogger,
      adapter,
    });

    expect(result).toMatchObject({ success: true, remoteId: 'run-7' });
    expect(requests[0]).toMatchObject({
      kind: 'remote_execution',
      sourceId: 'execution-bundle-1',
      destination: 'worker-pool:chromium',
    });
    expect(requests[0]!.payloadPath).toContain(
      path.join('.qaira', 'recovery', 'external-operations'),
    );
    expect(dispatchedBytes).toBe('IMMUTABLE-EVIDENCE');
  });

  it('creates a new operation when a committed source later contains new bytes', async () => {
    let dispatchNumber = 0;
    const keys: string[] = [];
    const adapter: ExternalOperationAdapter = {
      dispatch: async (request) => {
        dispatchNumber += 1;
        keys.push(request.idempotencyKey);
        return { remoteId: `upload-${dispatchNumber}` };
      },
    };

    const first = await upload(adapter);
    writeFileSync(payloadPath, 'NEW-EVIDENCE');
    const second = await upload(adapter);

    expect(first).toMatchObject({ success: true, remoteId: 'upload-1' });
    expect(second).toMatchObject({ success: true, remoteId: 'upload-2' });
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('uses prepared bytes after a crash even when the source later changes', async () => {
    const seen: string[] = [];
    const adapter: ExternalOperationAdapter = {
      dispatch: async (request) => {
        seen.push(readFileSync(request.payloadPath, 'utf8'));
        return { remoteId: 'upload-after-prepare' };
      },
      reconcile: async () => ({ status: 'absent' }),
    };
    await expect(
      upload(adapter, {
        faultInjector: (point: string) => {
          if (point === 'after_prepare') throw new Error('crash-after-prepare');
        },
      }),
    ).rejects.toThrow('crash-after-prepare');
    writeFileSync(payloadPath, 'LATER-CONTENT');

    const recovered = await upload(adapter);

    expect(recovered).toMatchObject({ success: true, remoteId: 'upload-after-prepare' });
    expect(seen).toEqual(['IMMUTABLE-EVIDENCE']);
  });

  it('reconciles a dispatch completed before its local commit without dispatching twice', async () => {
    const adapter: ExternalOperationAdapter = {
      dispatch: vi.fn(async () => ({ remoteId: 'remote-upload-1' })),
      reconcile: vi.fn(async () => ({
        status: 'committed' as const,
        receipt: { remoteId: 'remote-upload-1' },
      })),
    };
    const interrupted = await upload(adapter, {
      faultInjector: (point: string) => {
        if (point === 'after_dispatch') throw new Error('socket-closed-after-dispatch');
      },
    });
    expect(interrupted).toMatchObject({ success: false, reconciliationRequired: true });
    rmSync(payloadPath);

    const recovered = await upload(adapter);

    expect(recovered).toMatchObject({
      success: true,
      remoteId: 'remote-upload-1',
      recovered: true,
    });
    expect(adapter.dispatch).toHaveBeenCalledTimes(1);
    expect(adapter.reconcile).toHaveBeenCalledTimes(1);
    expect(keyedAudit().filter((entry) => entry.event === 'artifact.created')).toHaveLength(1);
  });

  it('replays a commit interrupted before staged-payload cleanup', async () => {
    let stagedPath = '';
    const adapter: ExternalOperationAdapter = {
      dispatch: vi.fn(async (request) => {
        stagedPath = request.payloadPath;
        return { remoteId: 'upload-committed-before-crash' };
      }),
    };
    await expect(
      upload(adapter, {
        faultInjector: (point: string) => {
          if (point === 'after_commit') throw new Error('crash-after-commit');
        },
      }),
    ).rejects.toThrow('crash-after-commit');
    expect(existsSync(stagedPath)).toBe(true);
    rmSync(payloadPath);

    const replayed = await upload(adapter);

    expect(replayed).toMatchObject({
      success: true,
      remoteId: 'upload-committed-before-crash',
      recovered: true,
    });
    expect(adapter.dispatch).toHaveBeenCalledTimes(1);
    expect(existsSync(stagedPath)).toBe(false);
  });

  it('blocks dispatch when a prepared immutable payload is corrupted', async () => {
    const dispatch = vi.fn(async () => ({ remoteId: 'must-not-run' }));
    const adapter: ExternalOperationAdapter = {
      dispatch,
      reconcile: async () => ({ status: 'absent' }),
    };
    await expect(
      upload(adapter, {
        faultInjector: (point: string) => {
          if (point === 'after_prepare') throw new Error('crash-after-prepare');
        },
      }),
    ).rejects.toThrow('crash-after-prepare');
    const recoveryDir = path.join(cwd, '.qaira', 'recovery', 'external-operations');
    const staged = path.join(
      recoveryDir,
      readdirSync(recoveryDir).find((name) => name.endsWith('.payload'))!,
    );
    writeFileSync(staged, 'CORRUPTED');

    const result = await upload(adapter);

    expect(result).toMatchObject({ success: false });
    expect(result.error).toMatch(/immutable external-operation payload/i);
    expect(result.reconciliationRequired).toBeUndefined();
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('blocks an ambiguous retry when the adapter has no reconciliation lookup', async () => {
    const adapter: ExternalOperationAdapter = {
      dispatch: vi.fn(async () => {
        throw new Error('transport closed');
      }),
    };
    const first = await upload(adapter);
    const replayed = await upload(adapter);

    expect(first).toMatchObject({ success: false, reconciliationRequired: true });
    expect(replayed).toMatchObject({
      success: false,
      reconciliationRequired: true,
      recovered: true,
    });
    expect(adapter.dispatch).toHaveBeenCalledTimes(1);
  });

  it('dispatches again only when reconciliation proves the operation absent', async () => {
    let attempt = 0;
    const adapter: ExternalOperationAdapter = {
      dispatch: vi.fn(async () => {
        attempt++;
        if (attempt === 1) throw new Error('ambiguous transport failure');
        return { remoteId: 'upload-retried-after-absent' };
      }),
      reconcile: vi.fn(async () => ({ status: 'absent' as const })),
    };
    expect(await upload(adapter)).toMatchObject({ reconciliationRequired: true });

    const recovered = await upload(adapter);

    expect(recovered).toMatchObject({ success: true, remoteId: 'upload-retried-after-absent' });
    expect(adapter.dispatch).toHaveBeenCalledTimes(2);
    expect(adapter.reconcile).toHaveBeenCalledTimes(1);
  });

  it('keeps unknown reconciliation blocked and does not dispatch', async () => {
    const firstAdapter: ExternalOperationAdapter = {
      dispatch: async () => {
        throw new Error('ambiguous transport failure');
      },
    };
    await upload(firstAdapter);
    const dispatch = vi.fn(async () => ({ remoteId: 'must-not-run' }));
    const adapter: ExternalOperationAdapter = {
      dispatch,
      reconcile: async () => ({ status: 'unknown', detail: 'provider lookup timed out' }),
    };

    const result = await upload(adapter);

    expect(result).toMatchObject({
      success: false,
      recovered: true,
      reconciliationRequired: true,
      error: 'provider lookup timed out',
    });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('allows retry after an adapter proves the first failure occurred before dispatch', async () => {
    let attempt = 0;
    const adapter: ExternalOperationAdapter = {
      dispatch: vi.fn(async () => {
        attempt++;
        if (attempt === 1) throw new ExternalOperationPreDispatchError('worker pool disabled');
        return { remoteId: 'run-after-config-fix' };
      }),
    };
    const first = await submitRemoteExecutionCrashSafe({
      projectRoot: cwd,
      workflowId,
      executionBundleId: 'execution-bundle-retry',
      destination: 'worker-pool:webkit',
      payloadPath,
      auditLogger,
      adapter,
    });
    const retried = await submitRemoteExecutionCrashSafe({
      projectRoot: cwd,
      workflowId,
      executionBundleId: 'execution-bundle-retry',
      destination: 'worker-pool:webkit',
      payloadPath,
      auditLogger,
      adapter,
    });

    expect(first).toMatchObject({ success: false, error: 'worker pool disabled' });
    expect(first.reconciliationRequired).toBeUndefined();
    expect(retried).toMatchObject({ success: true, remoteId: 'run-after-config-fix' });
    expect(adapter.dispatch).toHaveBeenCalledTimes(2);
  });

  it('refuses payloads outside the project before calling the adapter', async () => {
    const outside = path.join(tmpdir(), `qaira-outside-${ulid()}.zip`);
    writeFileSync(outside, 'OUTSIDE');
    const adapter: ExternalOperationAdapter = {
      dispatch: vi.fn(async () => ({ remoteId: 'must-not-run' })),
    };
    try {
      await expect(upload(adapter, { payloadPath: outside })).rejects.toMatchObject({
        code: 'qaira.external_operation.payload_outside_project',
      });
      expect(adapter.dispatch).not.toHaveBeenCalled();
    } finally {
      rmSync(outside, { force: true });
    }
  });

  it('derives stable keys and separates upload from remote execution', () => {
    const base = {
      workflowId,
      sourceId: 'source-1',
      destination: 'target-a',
      contentSha256: 'f'.repeat(64),
    };
    const uploadKey = createExternalOperationKey({ ...base, kind: 'artifact_upload' });
    expect(uploadKey).toBe(createExternalOperationKey({ ...base, kind: 'artifact_upload' }));
    expect(uploadKey).not.toBe(createExternalOperationKey({ ...base, kind: 'remote_execution' }));
  });
});
