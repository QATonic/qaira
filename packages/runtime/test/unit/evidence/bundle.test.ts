import { createHash, generateKeyPairSync } from 'node:crypto';
import { gzipSync, gunzipSync } from 'node:zlib';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid, type Artifact, type Workflow } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import { importEvidenceBundle, packEvidenceBundle } from '../../../src/evidence/archive.js';
import { exportEvidenceBundle, verifyEvidenceBundle } from '../../../src/evidence/bundle.js';
import { Storage } from '../../../src/storage/db.js';
import { ArtifactsRepository } from '../../../src/storage/repositories/artifacts.js';
import { WorkflowsRepository } from '../../../src/storage/repositories/workflows.js';

let root: string;
let storage: Storage;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'qaira-evidence-'));
  mkdirSync(path.join(root, '.qaira'), { recursive: true });
  storage = Storage.open(path.join(root, '.qaira', 'workflows.db'));
});

afterEach(() => {
  storage.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function seedWorkflow(): { workflow: Workflow; artifact: Artifact } {
  const now = '2026-08-23T00:00:00.000Z';
  const workflow: Workflow = {
    id: ulid(),
    command: 'test',
    args: { description: 'login' },
    state: 'completed',
    mode: 'LITE',
    status: 'succeeded',
    blockedReason: null,
    cost: { tokens: 10, usdCents: 1 },
    createdAt: now,
    updatedAt: now,
    finishedAt: now,
  };
  new WorkflowsRepository(storage.db).create(workflow);
  const audit = new AuditLogger(storage.db);
  audit.append({
    workflowId: workflow.id,
    phase: 'ORCHESTRATION',
    skillId: null,
    event: 'workflow.created',
    payload: { command: 'test' },
    actor: 'system',
    timestamp: now,
  });
  audit.append({
    workflowId: workflow.id,
    phase: 'ORCHESTRATION',
    skillId: null,
    event: 'workflow.completed',
    payload: {},
    actor: 'system',
    timestamp: now,
  });

  const artifactPath = path.join('.qaira', 'artifacts', 'result.json');
  const artifactAbsolute = path.join(root, artifactPath);
  mkdirSync(path.dirname(artifactAbsolute), { recursive: true });
  const artifactBytes = Buffer.from('{"passed":true}\n');
  writeFileSync(artifactAbsolute, artifactBytes);
  const artifact: Artifact = {
    id: ulid(),
    workflowId: workflow.id,
    skillId: 'run',
    type: 'RunResult',
    path: artifactPath,
    contentHash: createHash('sha256').update(artifactBytes).digest('hex'),
    confidence: 1,
    createdAt: now,
  };
  new ArtifactsRepository(storage.db).create(artifact);
  return { workflow, artifact };
}

describe('evidence bundle v1', () => {
  it('verifies the additive v1.1 forward-compatibility fixture', () => {
    const fixture = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../fixtures/evidence/v1.1-forward',
    );
    expect(verifyEvidenceBundle(fixture)).toMatchObject({
      valid: true,
      workflowId: '01J00000000000000000000000',
      fileCount: 2,
      auditEntryCount: 0,
    });
  });

  it('exports and verifies a portable workflow bundle', () => {
    const { workflow, artifact } = seedWorkflow();
    const outputDir = path.join(root, 'exports', workflow.id);
    const exported = exportEvidenceBundle({
      projectRoot: root,
      outputDir,
      workflowId: workflow.id,
      storage,
      bundleId: '01BUNDLE',
      createdAt: '2026-08-23T01:00:00.000Z',
    });

    expect(exported.manifest.schemaVersion).toBe('1.1.0');
    expect(exported.manifest.artifacts[0]?.metadata.id).toBe(artifact.id);
    expect(readFileSync(path.join(outputDir, 'manifest.sha256'), 'utf-8')).toContain(
      exported.manifestSha256,
    );
    const importedDir = path.join(root, 'imported-copy');
    cpSync(outputDir, importedDir, { recursive: true });
    expect(verifyEvidenceBundle(importedDir)).toMatchObject({
      valid: true,
      workflowId: workflow.id,
      auditEntryCount: 2,
      artifactCount: 1,
    });
  });

  it('signs and verifies the exact manifest with a trusted Ed25519 key', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const { workflow } = seedWorkflow();
    const outputDir = path.join(root, 'signed-bundle');
    const exported = exportEvidenceBundle({
      projectRoot: root,
      outputDir,
      workflowId: workflow.id,
      storage,
      signing: { privateKey, keyId: 'release-2026' },
    });

    expect(exported.manifest.signature).toMatchObject({
      algorithm: 'ed25519',
      keyId: 'release-2026',
      path: 'manifest.sig',
    });
    expect(readFileSync(path.join(outputDir, 'manifest.sig'), 'utf-8').trim()).toMatch(
      /^[A-Za-z0-9+/]{86}==$/,
    );
    expect(verifyEvidenceBundle(outputDir, { publicKey, requireSignature: true })).toMatchObject({
      valid: true,
      signed: true,
      signatureKeyId: 'release-2026',
    });
  });

  it('rejects signed evidence without the trusted key, with a wrong key, or after tampering', () => {
    const signer = generateKeyPairSync('ed25519');
    const wrongSigner = generateKeyPairSync('ed25519');
    const { workflow } = seedWorkflow();
    const outputDir = path.join(root, 'signed-bundle');
    exportEvidenceBundle({
      projectRoot: root,
      outputDir,
      workflowId: workflow.id,
      storage,
      signing: { privateKey: signer.privateKey, keyId: 'release-2026' },
    });

    expect(() => verifyEvidenceBundle(outputDir)).toThrow(/no trusted public key/i);
    expect(() => verifyEvidenceBundle(outputDir, { publicKey: wrongSigner.publicKey })).toThrow(
      /does not match signature key/i,
    );
    writeFileSync(path.join(outputDir, 'manifest.sig'), `${Buffer.alloc(64).toString('base64')}\n`);
    expect(() => verifyEvidenceBundle(outputDir, { publicKey: signer.publicKey })).toThrow(
      /signature does not match/i,
    );
  });

  it('can require signatures while retaining default compatibility for unsigned v1 bundles', () => {
    const { workflow } = seedWorkflow();
    const outputDir = path.join(root, 'unsigned-bundle');
    exportEvidenceBundle({
      projectRoot: root,
      outputDir,
      workflowId: workflow.id,
      storage,
    });
    expect(verifyEvidenceBundle(outputDir)).toMatchObject({ valid: true, signed: false });
    expect(() => verifyEvidenceBundle(outputDir, { requireSignature: true })).toThrow(
      /not signed/i,
    );
  });

  it('packs and imports signed archives only with a trusted verification key', () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const { workflow } = seedWorkflow();
    const bundleDir = path.join(root, 'signed-bundle');
    exportEvidenceBundle({
      projectRoot: root,
      outputDir: bundleDir,
      workflowId: workflow.id,
      storage,
      signing: { privateKey, keyId: 'release-2026' },
    });
    const archivePath = path.join(root, 'signed.tar.gz');
    expect(() => packEvidenceBundle(bundleDir, archivePath)).toThrow(/no trusted public key/i);
    packEvidenceBundle(bundleDir, archivePath, { publicKey, requireSignature: true });
    const imported = importEvidenceBundle(archivePath, path.join(root, 'signed-import'), {
      publicKey,
      requireSignature: true,
    });
    expect(imported.verified).toMatchObject({ signed: true, signatureKeyId: 'release-2026' });
  });

  it('detects copied artifact tampering', () => {
    const { workflow } = seedWorkflow();
    const outputDir = path.join(root, 'bundle');
    const exported = exportEvidenceBundle({
      projectRoot: root,
      outputDir,
      workflowId: workflow.id,
      storage,
    });
    const artifactPath = exported.manifest.artifacts[0]!.bundlePath;
    writeFileSync(path.join(outputDir, ...artifactPath.split('/')), 'tampered');
    expect(() => verifyEvidenceBundle(outputDir)).toThrow(/failed verification/);
  });

  it('rejects undeclared files in an otherwise valid bundle', () => {
    const { workflow } = seedWorkflow();
    const outputDir = path.join(root, 'bundle');
    exportEvidenceBundle({
      projectRoot: root,
      outputDir,
      workflowId: workflow.id,
      storage,
    });
    writeFileSync(path.join(outputDir, 'undeclared.txt'), 'not in the manifest');
    expect(() => verifyEvidenceBundle(outputDir)).toThrow(/undeclared file/);
  });

  it('packs, imports, and verifies a portable tar.gz archive atomically', () => {
    const { workflow } = seedWorkflow();
    const bundleDir = path.join(root, 'bundle');
    exportEvidenceBundle({
      projectRoot: root,
      outputDir: bundleDir,
      workflowId: workflow.id,
      storage,
    });
    const archivePath = path.join(root, 'archives', `${workflow.id}.tar.gz`);
    const packed = packEvidenceBundle(bundleDir, archivePath);
    expect(packed).toMatchObject({ workflowId: workflow.id, fileCount: 3 });

    const outputDir = path.join(root, 'imported');
    const imported = importEvidenceBundle(archivePath, outputDir);
    expect(imported.verified).toMatchObject({
      valid: true,
      workflowId: workflow.id,
      auditEntryCount: 2,
      artifactCount: 1,
    });
    expect(verifyEvidenceBundle(outputDir).manifestSha256).toBe(packed.manifestSha256);
  });

  it('rejects archive traversal without leaving an output directory', () => {
    const { workflow } = seedWorkflow();
    const bundleDir = path.join(root, 'bundle');
    exportEvidenceBundle({
      projectRoot: root,
      outputDir: bundleDir,
      workflowId: workflow.id,
      storage,
    });
    const archivePath = path.join(root, 'bundle.tar.gz');
    packEvidenceBundle(bundleDir, archivePath);

    const tar = gunzipSync(readFileSync(archivePath));
    tar.fill(0, 0, 100);
    Buffer.from('../escape.json').copy(tar, 0);
    tar.fill(0x20, 148, 156);
    const checksum = tar.subarray(0, 512).reduce((sum, byte) => sum + byte, 0);
    Buffer.from(`${checksum.toString(8).padStart(6, '0')}\0 `).copy(tar, 148);
    const malicious = path.join(root, 'traversal.tar.gz');
    writeFileSync(malicious, gzipSync(tar));

    const outputDir = path.join(root, 'unsafe-import');
    expect(() => importEvidenceBundle(malicious, outputDir)).toThrow(/unsafe path/);
    expect(() => readFileSync(path.join(root, 'escape.json'))).toThrow();
    expect(() => readFileSync(path.join(outputDir, 'manifest.json'))).toThrow();
  });

  it('rejects unknown workflows without leaving a partial bundle', () => {
    const outputDir = path.join(root, 'missing');
    expect(() =>
      exportEvidenceBundle({
        projectRoot: root,
        outputDir,
        workflowId: 'missing',
        storage,
      }),
    ).toThrow(/was not found/);
    expect(() => readFileSync(path.join(outputDir, 'manifest.json'))).toThrow();
  });

  it.skipIf(process.platform === 'win32')(
    'rejects artifact symlinks that resolve outside the project',
    () => {
      const { workflow, artifact } = seedWorkflow();
      const outside = path.join(tmpdir(), `qaira-secret-${ulid()}.txt`);
      writeFileSync(outside, 'outside');
      const linked = path.join(root, '.qaira', 'artifacts', 'linked.txt');
      symlinkSync(outside, linked, 'file');
      storage.db
        .prepare('UPDATE artifacts SET path = ?, content_hash = ? WHERE id = ?')
        .run(
          path.relative(root, linked),
          createHash('sha256').update('outside').digest('hex'),
          artifact.id,
        );
      try {
        expect(() =>
          exportEvidenceBundle({
            projectRoot: root,
            outputDir: path.join(root, 'bundle'),
            workflowId: workflow.id,
            storage,
          }),
        ).toThrow(/symlink resolves outside/);
      } finally {
        rmSync(outside, { force: true });
      }
    },
  );
});

// OpenAI live run (O18): bundles held the workflow, audit log and DesignSpec,
// but not the generated tests or what happened when they ran.
describe('evidence bundle — generated tests and results', () => {
  it('includes the tests as generated and the run results', () => {
    const { workflow } = seedWorkflow();
    new AuditLogger(storage.db).append({
      workflowId: workflow.id,
      phase: 'WRITING',
      skillId: 'write.web',
      event: 'artifact.created',
      payload: {
        kind: 'skill_output',
        skillId: 'write.web',
        output: {
          files: [{ path: 'tests/login/login.spec.ts', kind: 'spec', contents: "test('S1');\n" }],
        },
        confidence: 0.9,
        durable: true,
      },
      actor: 'system',
    });
    storage.db
      .prepare(
        `INSERT INTO runs (id, workflow_id, test_pattern, status, passed_count, failed_count,
           flaky_count, skipped_count, duration_ms, artifacts_path, started_at, finished_at)
         VALUES ('RUN1', ?, NULL, 'failed', 0, 1, 0, 0, 10, '/tmp/x', ?, ?)`,
      )
      .run(workflow.id, '2026-08-23T00:00:00.000Z', '2026-08-23T00:00:01.000Z');
    storage.db
      .prepare(
        `INSERT INTO test_results (id, run_id, test_name, test_file, status, duration_ms, error_message, classification_json)
         VALUES ('TR1', 'RUN1', 'login > S1', 'login/login.spec.ts', 'failed', 10, 'boom', NULL)`,
      )
      .run();

    const outputDir = path.join(root, 'exports', workflow.id);
    exportEvidenceBundle({ projectRoot: root, storage, workflowId: workflow.id, outputDir });
    const manifest = JSON.parse(readFileSync(path.join(outputDir, 'manifest.json'), 'utf-8')) as {
      files: Array<{ path: string; kind: string }>;
    };
    expect(manifest.files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'generated/tests/login/login.spec.ts', kind: 'generated' }),
        expect.objectContaining({ path: 'results.json', kind: 'results' }),
      ]),
    );
    expect(readFileSync(path.join(outputDir, 'generated/tests/login/login.spec.ts'), 'utf-8')).toBe(
      "test('S1');\n",
    );
    const results = JSON.parse(readFileSync(path.join(outputDir, 'results.json'), 'utf-8')) as {
      runs: Array<{ id: string; tests: Array<{ testName: string; status: string }> }>;
    };
    expect(results.runs[0]).toMatchObject({
      id: 'RUN1',
      tests: [{ testName: 'login > S1', status: 'failed' }],
    });
    expect(verifyEvidenceBundle(outputDir).valid).toBe(true);
  });
});
