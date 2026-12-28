import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as yamlParse, stringify as yamlStringify } from 'yaml';
import { AuditLogger, Storage, WorkflowsRepository } from '@qaira/runtime';
import { ulid, type Workflow } from '@qaira/shared';
import { runEvidence } from '../../../src/commands/evidence.js';
import { runInit } from '../../../src/commands/init.js';
import { ExitCode } from '../../../src/exit-codes.js';

let root: string;
let storage: Storage;
const originalPrivateKey = process.env['QAIRA_EVIDENCE_SIGNING_PRIVATE_KEY'];
const originalPublicKey = process.env['QAIRA_EVIDENCE_SIGNING_PUBLIC_KEY'];

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'qaira-evidence-cli-'));
  runInit({ cwd: root, nonInteractive: true, force: true });
  storage = Storage.open(path.join(root, '.qaira', 'workflows.db'), { skipMigrations: true });
});

afterEach(() => {
  storage.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  if (originalPrivateKey === undefined) delete process.env['QAIRA_EVIDENCE_SIGNING_PRIVATE_KEY'];
  else process.env['QAIRA_EVIDENCE_SIGNING_PRIVATE_KEY'] = originalPrivateKey;
  if (originalPublicKey === undefined) delete process.env['QAIRA_EVIDENCE_SIGNING_PUBLIC_KEY'];
  else process.env['QAIRA_EVIDENCE_SIGNING_PUBLIC_KEY'] = originalPublicKey;
});

function seedWorkflow(): string {
  const id = ulid();
  const now = '2026-08-23T00:00:00.000Z';
  const workflow: Workflow = {
    id,
    command: 'test',
    args: {},
    state: 'completed',
    mode: 'LITE',
    status: 'succeeded',
    blockedReason: null,
    cost: { tokens: 0, usdCents: 0 },
    createdAt: now,
    updatedAt: now,
    finishedAt: now,
  };
  new WorkflowsRepository(storage.db).create(workflow);
  new AuditLogger(storage.db).append({
    workflowId: id,
    phase: 'ORCHESTRATION',
    skillId: null,
    event: 'workflow.completed',
    payload: {},
    actor: 'system',
    timestamp: now,
  });
  return id;
}

describe('runEvidence', () => {
  it('exports then verifies a workflow bundle', async () => {
    const workflowId = seedWorkflow();
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const exported = await runEvidence({
        verb: 'export',
        cwd: root,
        workflowId,
        outputDir: 'portable-bundle',
        storage,
        quiet: true,
      });
      expect(exported.exitCode).toBe(ExitCode.SUCCESS);

      const verified = await runEvidence({
        verb: 'verify',
        cwd: root,
        bundleDir: 'portable-bundle',
        quiet: true,
      });
      expect(verified.exitCode).toBe(ExitCode.SUCCESS);
      expect(verified.verified?.workflowId).toBe(workflowId);
    } finally {
      stdout.mockRestore();
    }
  });

  it('applies configured signing to export and trusted-key verification', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    process.env['QAIRA_EVIDENCE_SIGNING_PRIVATE_KEY'] = privateKey
      .export({ format: 'pem', type: 'pkcs8' })
      .toString();
    process.env['QAIRA_EVIDENCE_SIGNING_PUBLIC_KEY'] = publicKey
      .export({ format: 'pem', type: 'spki' })
      .toString();
    const configPath = path.join(root, '.qaira', 'config.yaml');
    const config = yamlParse(readFileSync(configPath, 'utf-8')) as Record<string, unknown>;
    config['evidence'] = {
      signing: {
        enabled: true,
        privateKeyEnv: 'QAIRA_EVIDENCE_SIGNING_PRIVATE_KEY',
        publicKeyEnv: 'QAIRA_EVIDENCE_SIGNING_PUBLIC_KEY',
        keyId: 'release-2026',
      },
    };
    writeFileSync(configPath, yamlStringify(config));

    const workflowId = seedWorkflow();
    const exported = await runEvidence({
      verb: 'export',
      cwd: root,
      workflowId,
      outputDir: 'signed-bundle',
      storage,
      quiet: true,
    });
    expect(exported).toMatchObject({
      exitCode: ExitCode.SUCCESS,
      exported: { manifest: { signature: { keyId: 'release-2026' } } },
    });
    const verified = await runEvidence({
      verb: 'verify',
      cwd: root,
      bundleDir: 'signed-bundle',
      quiet: true,
    });
    expect(verified).toMatchObject({
      exitCode: ExitCode.SUCCESS,
      verified: { signed: true, signatureKeyId: 'release-2026' },
    });

    delete process.env['QAIRA_EVIDENCE_SIGNING_PUBLIC_KEY'];
    expect(
      (await runEvidence({ verb: 'verify', cwd: root, bundleDir: 'signed-bundle', quiet: true }))
        .error?.code,
    ).toBe('qaira.evidence.verification_key_missing');

    delete process.env['QAIRA_EVIDENCE_SIGNING_PRIVATE_KEY'];
    expect(
      (
        await runEvidence({
          verb: 'export',
          cwd: root,
          workflowId,
          outputDir: 'missing-private-key',
          storage,
          quiet: true,
        })
      ).error?.code,
    ).toBe('qaira.evidence.signing_private_key_missing');
    expect(existsSync(path.join(root, 'missing-private-key'))).toBe(false);
  });

  it('packs and imports an exported bundle', async () => {
    const workflowId = seedWorkflow();
    const exported = await runEvidence({
      verb: 'export',
      cwd: root,
      workflowId,
      outputDir: 'portable-bundle',
      storage,
      quiet: true,
    });
    expect(exported.exitCode).toBe(ExitCode.SUCCESS);

    const packed = await runEvidence({
      verb: 'pack',
      cwd: root,
      bundleDir: 'portable-bundle',
      archivePath: 'portable-bundle.tar.gz',
      quiet: true,
    });
    expect(packed.exitCode).toBe(ExitCode.SUCCESS);

    const imported = await runEvidence({
      verb: 'import',
      cwd: root,
      archivePath: 'portable-bundle.tar.gz',
      outputDir: 'imported-bundle',
      quiet: true,
    });
    expect(imported.exitCode).toBe(ExitCode.SUCCESS);
    expect(imported.imported?.verified.workflowId).toBe(workflowId);
  });

  it('returns stable errors for missing required inputs', async () => {
    expect((await runEvidence({ verb: 'export', cwd: root })).error?.code).toBe(
      'qaira.evidence.workflow_required',
    );
    expect((await runEvidence({ verb: 'verify', cwd: root })).error?.code).toBe(
      'qaira.evidence.path_required',
    );
    expect((await runEvidence({ verb: 'pack', cwd: root })).error?.code).toBe(
      'qaira.evidence.path_required',
    );
    expect((await runEvidence({ verb: 'import', cwd: root })).error?.code).toBe(
      'qaira.evidence.path_required',
    );
  });

  it('emits human and JSON envelopes for every portable bundle verb', async () => {
    const workflowId = seedWorkflow();
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      for (const [json, outputDir] of [
        [false, 'bundle-human'],
        [true, 'bundle-json'],
      ] as const) {
        stdout.mockClear();
        const result = await runEvidence({
          verb: 'export',
          cwd: root,
          workflowId,
          outputDir,
          storage,
          json,
        });
        expect(result.exitCode).toBe(ExitCode.SUCCESS);
        const output = stdout.mock.calls.map((call) => String(call[0])).join('');
        expect(output).toContain(json ? '"event":"evidence.exported"' : 'Evidence exported');
      }

      for (const json of [false, true]) {
        stdout.mockClear();
        const result = await runEvidence({
          verb: 'verify',
          cwd: root,
          bundleDir: 'bundle-human',
          json,
        });
        expect(result.exitCode).toBe(ExitCode.SUCCESS);
        const output = stdout.mock.calls.map((call) => String(call[0])).join('');
        expect(output).toContain(json ? '"event":"evidence.verified"' : 'Evidence verified');
      }

      for (const json of [false, true]) {
        const archivePath = json ? 'bundle-json.tar.gz' : 'bundle-human.tar.gz';
        stdout.mockClear();
        const result = await runEvidence({
          verb: 'pack',
          cwd: root,
          bundleDir: 'bundle-human',
          archivePath,
          json,
        });
        expect(result.exitCode).toBe(ExitCode.SUCCESS);
        const output = stdout.mock.calls.map((call) => String(call[0])).join('');
        expect(output).toContain(json ? '"event":"evidence.packed"' : 'Evidence packed');
      }

      for (const json of [false, true]) {
        stdout.mockClear();
        const result = await runEvidence({
          verb: 'import',
          cwd: root,
          archivePath: 'bundle-human.tar.gz',
          outputDir: json ? 'import-json' : 'import-human',
          json,
        });
        expect(result.exitCode).toBe(ExitCode.SUCCESS);
        const output = stdout.mock.calls.map((call) => String(call[0])).join('');
        expect(output).toContain(json ? '"event":"evidence.imported"' : 'Evidence imported');
      }
    } finally {
      stdout.mockRestore();
    }
  });

  it('uses the default output path and owns storage when no test seam is supplied', async () => {
    const workflowId = seedWorkflow();
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const result = await runEvidence({ verb: 'export', cwd: root, workflowId, quiet: true });
      expect(result.exitCode).toBe(ExitCode.SUCCESS);
      expect(existsSync(path.join(root, '.qaira', 'evidence', workflowId, 'manifest.json'))).toBe(
        true,
      );
    } finally {
      stdout.mockRestore();
    }
  });

  it('returns stable errors for uninitialized projects and malformed inputs', async () => {
    const bare = mkdtempSync(path.join(tmpdir(), 'qaira-evidence-bare-'));
    try {
      expect(
        (await runEvidence({ verb: 'export', cwd: bare, workflowId: 'missing' })).error?.code,
      ).toBe('qaira.evidence.not_initialized');
    } finally {
      rmSync(bare, { recursive: true, force: true });
    }

    expect(
      (
        await runEvidence({
          verb: 'pack',
          cwd: root,
          bundleDir: 'missing-bundle',
          archivePath: 'missing.tar.gz',
        })
      ).error?.code,
    ).toMatch(/^qaira\.evidence\./);
    expect(
      (await runEvidence({ verb: 'verify', cwd: root, bundleDir: 'missing-bundle' })).error?.code,
    ).toMatch(/^qaira\.evidence\./);

    writeFileSync(path.join(root, 'invalid.tar.gz'), 'not-a-tarball');
    expect(
      (
        await runEvidence({
          verb: 'import',
          cwd: root,
          archivePath: 'invalid.tar.gz',
          outputDir: 'invalid-import',
        })
      ).error?.code,
    ).toMatch(/^qaira\.evidence\./);
  });
});
