import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import {
  sealWorkflowManifest,
  verifyWorkflowManifests,
} from '../../../src/evidence/workflow-manifest.js';
import { Storage } from '../../../src/storage/db.js';
import { ArtifactsRepository } from '../../../src/storage/repositories/artifacts.js';
import { WorkflowsRepository } from '../../../src/storage/repositories/workflows.js';

let root: string;
let storage: Storage;
let audit: AuditLogger;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'qaira-manifest-'));
  mkdirSync(path.join(root, '.qaira'), { recursive: true });
  storage = Storage.open(path.join(root, '.qaira', 'workflows.db'));
  audit = new AuditLogger(storage.db);
});
afterEach(() => {
  storage.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function seed(status: 'succeeded' | 'running' = 'succeeded'): { workflowId: string; file: string } {
  const workflowId = ulid();
  new WorkflowsRepository(storage.db).create({
    id: workflowId,
    command: 'test',
    args: {},
    state: status === 'succeeded' ? 'completed' : 'design',
    mode: 'LITE',
    status,
    blockedReason: null,
    cost: { tokens: 0, usdCents: 0 },
    createdAt: '2026-10-17T00:00:00.000Z',
    updatedAt: '2026-10-17T00:00:00.000Z',
    finishedAt: status === 'succeeded' ? '2026-10-17T00:01:00.000Z' : null,
  });
  const rel = path.join('.qaira', 'specs', workflowId, 'DesignSpec.json');
  const file = path.join(root, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  const bytes = Buffer.from('{"scenarios":[]}\n');
  writeFileSync(file, bytes);
  new ArtifactsRepository(storage.db).create({
    id: ulid(),
    workflowId,
    skillId: 'design.web',
    type: 'DesignSpec',
    path: rel,
    contentHash: createHash('sha256').update(bytes).digest('hex'),
    confidence: 0.9,
    createdAt: '2026-10-17T00:00:30.000Z',
  });
  audit.append({
    workflowId,
    phase: 'ORCHESTRATION',
    skillId: null,
    event: 'workflow.completed',
    payload: {},
    actor: 'system',
  });
  return { workflowId, file };
}

const verify = (publicKey?: string) =>
  verifyWorkflowManifests({
    storage,
    auditLogger: audit,
    projectRoot: root,
    ...(publicKey !== undefined ? { publicKey } : {}),
  });

describe('sealWorkflowManifest', () => {
  it('seals a finished workflow once, listing its artifacts', () => {
    const { workflowId } = seed();
    const sealed = sealWorkflowManifest({
      storage,
      auditLogger: audit,
      projectRoot: root,
      workflowId,
    });
    expect(sealed).not.toBeNull();
    const manifest = JSON.parse(readFileSync(sealed!.path, 'utf-8'));
    expect(manifest).toMatchObject({
      workflowId,
      status: 'succeeded',
      artifacts: [{ type: 'DesignSpec' }],
    });
    expect(
      sealWorkflowManifest({ storage, auditLogger: audit, projectRoot: root, workflowId }),
    ).toBeNull();
    expect(verify()).toEqual({ checked: 1, signed: 0, problems: [] });
    expect(audit.verifyChain().valid).toBe(true);
  });

  it('does not seal a workflow that has not finished', () => {
    const { workflowId } = seed('running');
    expect(
      sealWorkflowManifest({ storage, auditLogger: audit, projectRoot: root, workflowId }),
    ).toBeNull();
  });
});

describe('verifyWorkflowManifests', () => {
  it('reports a modified and a missing artifact', () => {
    const a = seed();
    const b = seed();
    for (const s of [a, b]) {
      sealWorkflowManifest({
        storage,
        auditLogger: audit,
        projectRoot: root,
        workflowId: s.workflowId,
      });
    }
    writeFileSync(a.file, '{"scenarios":["tampered"]}\n');
    unlinkSync(b.file);
    const kinds = verify().problems.map((p) => [p.workflowId, p.kind]);
    expect(kinds).toEqual(
      expect.arrayContaining([
        [a.workflowId, 'artifact_modified'],
        [b.workflowId, 'artifact_missing'],
      ]),
    );
  });

  it('reports a manifest edited after sealing', () => {
    const { workflowId } = seed();
    const sealed = sealWorkflowManifest({
      storage,
      auditLogger: audit,
      projectRoot: root,
      workflowId,
    })!;
    writeFileSync(
      sealed.path,
      readFileSync(sealed.path, 'utf-8').replace('"succeeded"', '"failed"'),
    );
    expect(verify().problems.map((p) => p.kind)).toContain('manifest_modified');
  });

  it('signs with the evidence key and rejects a signature from another key', () => {
    const { workflowId } = seed();
    const signer = generateKeyPairSync('ed25519');
    const other = generateKeyPairSync('ed25519');
    const pem = (k: { export: (o: object) => string | Buffer }, type: string) =>
      k.export({ type, format: 'pem' }).toString();
    const sealed = sealWorkflowManifest({
      storage,
      auditLogger: audit,
      projectRoot: root,
      workflowId,
      signing: { privateKey: pem(signer.privateKey, 'pkcs8') },
    })!;
    expect(sealed.signed).toBe(true);
    expect(verify(pem(signer.publicKey, 'spki'))).toEqual({ checked: 1, signed: 1, problems: [] });
    expect(verify(pem(other.publicKey, 'spki')).problems.map((p) => p.kind)).toEqual([
      'signature_invalid',
    ]);
  });
});
