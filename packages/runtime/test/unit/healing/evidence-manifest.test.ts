import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  symlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid, type LocatorFix, type Workflow } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import { sha256Hex } from '../../../src/audit/hash.js';
import { exportEvidenceBundle, verifyEvidenceBundle } from '../../../src/evidence/bundle.js';
import {
  commitPreparedHealingEvidence,
  completeHealingEvidence,
  findLatestHealingEvidence,
  findPendingHealingEvidence,
  findPreparedHealingEvidence,
  prepareHealingEvidence,
  recordHealingEvidence,
  recoverPreparedHealingPatch,
  rollbackHealingPatch,
} from '../../../src/healing/evidence-manifest.js';
import { Storage } from '../../../src/storage/db.js';
import { ArtifactsRepository } from '../../../src/storage/repositories/artifacts.js';
import { WorkflowsRepository } from '../../../src/storage/repositories/workflows.js';

let cwd: string;
let storage: Storage;
let auditLogger: AuditLogger;
let workflowId: string;

const oldLocator = "page.getByTestId('login')";
const newLocator = "page.getByRole('button', { name: 'Sign in' })";
const beforeContents = `async function login(page: any) { await ${oldLocator}.click(); }\n`;
const afterContents = beforeContents.replace(oldLocator, newLocator);
const fix: LocatorFix = {
  oldLocator,
  newLocator,
  fixKind: 'selector_updated',
  confidence: 0.94,
  reasoning: 'Use the stable accessible role and name.',
  candidatesConsidered: [
    { locator: "page.getByText('Sign in')", rejected_reason: 'less specific' },
  ],
};
const validation = {
  profile: 'playwright-strict-v1-differential-healing',
  status: 'passed',
  compiler: { performed: true, version: '5.9.3' },
  diagnostics: [],
  beforeDiagnosticCount: 0,
  afterDiagnosticCount: 0,
} as const;

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'qaira-healing-evidence-'));
  mkdirSync(path.join(cwd, '.qaira'), { recursive: true });
  storage = Storage.open(':memory:');
  auditLogger = new AuditLogger(storage.db);
  workflowId = ulid();
  const now = '2026-09-05T00:00:00.000Z';
  const workflow: Workflow = {
    id: workflowId,
    command: 'fix',
    args: {},
    state: 'healing',
    mode: 'TRUST',
    status: 'running',
    blockedReason: null,
    cost: { tokens: 0, usdCents: 0 },
    createdAt: now,
    updatedAt: now,
    finishedAt: null,
  };
  new WorkflowsRepository(storage.db).create(workflow);
});

afterEach(() => {
  storage.close();
  rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('healing evidence manifest', () => {
  it('stages evidence before publication and recovers the exact patch idempotently', () => {
    const testFile = path.join(cwd, 'tests', 'login.spec.ts');
    mkdirSync(path.dirname(testFile), { recursive: true });
    writeFileSync(testFile, beforeContents);
    const prepared = prepareHealingEvidence({
      projectRoot: cwd,
      workflowId,
      testFile,
      fix,
      pageSnapshot: {
        url: 'https://user:secret@example.test/login?token=secret',
        html: '<button>Sign in</button>',
      },
      beforeContents,
      afterContents,
      validation,
      verdict: 'pending_reverification',
      storage,
      auditLogger,
      evidenceId: '01PREPARED',
      createdAt: '2026-09-05T00:00:30.000Z',
    });

    expect(new ArtifactsRepository(storage.db).listByWorkflow(workflowId)).toEqual([]);
    expect(findPreparedHealingEvidence({ projectRoot: cwd, workflowId, storage })).toEqual(
      prepared,
    );
    const journal = readFileSync(path.join(cwd, prepared.stagedPath), 'utf-8');
    expect(journal).not.toContain('<button>');
    expect(journal).not.toContain('secret');
    expect(recoverPreparedHealingPatch({ projectRoot: cwd, prepared })).toEqual({
      status: 'applied',
    });
    expect(readFileSync(testFile, 'utf-8')).toBe(afterContents);
    expect(recoverPreparedHealingPatch({ projectRoot: cwd, prepared })).toEqual({
      status: 'already_applied',
    });

    const committed = commitPreparedHealingEvidence({
      projectRoot: cwd,
      prepared,
      storage,
      auditLogger,
    });
    expect(committed.path).toBe(prepared.path);
    expect(findPreparedHealingEvidence({ projectRoot: cwd, workflowId, storage })).toBeNull();
    expect(new ArtifactsRepository(storage.db).listByWorkflow(workflowId)).toEqual([
      committed.artifact,
    ]);
    expect(
      commitPreparedHealingEvidence({ projectRoot: cwd, prepared, storage, auditLogger }),
    ).toEqual(committed);
    expect(
      auditLogger.listEntries({ workflowId }).filter((entry) => entry.event === 'artifact.created'),
    ).toHaveLength(1);
  });

  it('recovers an evidence file renamed before its database transaction committed', () => {
    const prepared = prepareHealingEvidence({
      projectRoot: cwd,
      workflowId,
      testFile: 'tests/login.spec.ts',
      fix,
      pageSnapshot: { url: 'https://example.test/login', html: '<button>Sign in</button>' },
      beforeContents,
      afterContents,
      validation,
      verdict: 'pending_reverification',
      storage,
      auditLogger,
      evidenceId: '01RENAMED',
    });
    renameSync(path.join(cwd, prepared.stagedPath), path.join(cwd, prepared.path));

    const recovered = findPreparedHealingEvidence({ projectRoot: cwd, workflowId, storage });
    expect(recovered?.stagedPath).toBe(prepared.path);
    const committed = commitPreparedHealingEvidence({
      projectRoot: cwd,
      prepared: recovered!,
      storage,
      auditLogger,
    });
    expect(committed.manifest.evidenceId).toBe('01RENAMED');
    expect(findPreparedHealingEvidence({ projectRoot: cwd, workflowId, storage })).toBeNull();
  });

  it('rejects a prepared transaction when the source changed independently', () => {
    const testFile = path.join(cwd, 'tests', 'login.spec.ts');
    mkdirSync(path.dirname(testFile), { recursive: true });
    writeFileSync(testFile, beforeContents);
    const prepared = prepareHealingEvidence({
      projectRoot: cwd,
      workflowId,
      testFile,
      fix,
      pageSnapshot: { url: 'https://example.test/login', html: '<button>Sign in</button>' },
      beforeContents,
      afterContents,
      validation,
      verdict: 'pending_reverification',
      storage,
      auditLogger,
    });
    const userContents = `${beforeContents}// independent user edit\n`;
    writeFileSync(testFile, userContents);

    expect(recoverPreparedHealingPatch({ projectRoot: cwd, prepared })).toEqual({
      status: 'rejected',
      reason: 'source_changed',
    });
    expect(readFileSync(testFile, 'utf-8')).toBe(userContents);
  });

  // A journal edited on disk keeps its schema consistent (proposal, forward, reverse and digest
  // all rewritten together), so only re-running the locator-only guard can refuse it.
  function tamperedToAction<T extends { proposal: LocatorFix; patch: Record<string, unknown> }>(
    manifest: T,
    original: string,
  ): T {
    const injected = 'page.waitForTimeout(60_000)';
    return {
      ...manifest,
      proposal: { ...manifest.proposal, newLocator: injected },
      patch: {
        ...manifest.patch,
        afterSha256: sha256Hex(original.replace(oldLocator, injected)),
        forward: { from: oldLocator, to: injected },
        reverse: { from: injected, to: oldLocator },
      },
    };
  }

  it('re-runs the locator-only guard before recovering a journaled patch', () => {
    const testFile = path.join(cwd, 'tests', 'login.spec.ts');
    mkdirSync(path.dirname(testFile), { recursive: true });
    writeFileSync(testFile, beforeContents);
    const prepared = prepareHealingEvidence({
      projectRoot: cwd,
      workflowId,
      testFile,
      fix,
      pageSnapshot: { url: 'https://example.test/login', html: '<button>Sign in</button>' },
      beforeContents,
      afterContents,
      validation,
      verdict: 'pending_reverification',
      storage,
      auditLogger,
    });
    const tampered = { ...prepared, manifest: tamperedToAction(prepared.manifest, beforeContents) };

    expect(recoverPreparedHealingPatch({ projectRoot: cwd, prepared: tampered })).toEqual({
      status: 'rejected',
      reason: 'semantic_guard_failed',
    });
    expect(readFileSync(testFile, 'utf-8')).toBe(beforeContents);
  });

  it('re-runs the locator-only guard before rolling back a journaled patch', () => {
    const injected = 'page.waitForTimeout(60_000)';
    const testFile = path.join(cwd, 'tests', 'login.spec.ts');
    mkdirSync(path.dirname(testFile), { recursive: true });
    writeFileSync(testFile, afterContents);
    const pending = recordHealingEvidence({
      projectRoot: cwd,
      workflowId,
      testFile,
      fix,
      pageSnapshot: { url: 'https://example.test/login', html: '<button>Sign in</button>' },
      beforeContents,
      afterContents,
      validation,
      verdict: 'pending_reverification',
      storage,
      auditLogger,
    });
    // The file now holds an injected statement; a tampered journal claims it as the "after"
    // state so that rollback would rewrite it — guarded, it must refuse.
    const onDisk = beforeContents.replace(oldLocator, injected);
    writeFileSync(testFile, onDisk);
    const tampered = {
      ...tamperedToAction(pending.manifest, beforeContents),
      patch: {
        ...tamperedToAction(pending.manifest, beforeContents).patch,
        afterSha256: sha256Hex(onDisk),
      },
    };

    expect(rollbackHealingPatch({ projectRoot: cwd, evidence: tampered })).toEqual({
      performed: false,
      reason: 'semantic_guard_failed',
    });
    expect(readFileSync(testFile, 'utf-8')).toBe(onDisk);
  });

  it('persists redacted, hashed, reversible evidence and exports it in bundle v1', () => {
    const record = recordHealingEvidence({
      projectRoot: cwd,
      workflowId,
      testFile: 'tests/login.spec.ts',
      fix,
      pageSnapshot: {
        url: 'https://user:secret@example.test/login?token=secret#fragment',
        html: '<button>Sign in</button>',
        accessibilityTree: { role: 'button', name: 'Sign in' },
      },
      beforeContents,
      afterContents,
      validation,
      verdict: 'pending_reverification',
      storage,
      auditLogger,
      evidenceId: '01PENDING',
      createdAt: '2026-09-05T00:01:00.000Z',
    });

    const stored = readFileSync(path.join(cwd, record.path), 'utf-8');
    expect(stored).not.toContain('<button>');
    expect(stored).not.toContain('secret');
    expect(record.manifest.domEvidence.url).toBe('https://example.test/login');
    expect(record.manifest.domEvidence.htmlSizeBytes).toBe(24);
    expect(record.manifest.patch.reverse).toEqual({ from: newLocator, to: oldLocator });
    expect(record.manifest.semanticChecks.map((check) => check.status)).toEqual([
      'passed',
      'passed',
    ]);

    const artifacts = new ArtifactsRepository(storage.db).listByWorkflow(
      workflowId,
      'HealingEvidence',
    );
    expect(artifacts).toEqual([record.artifact]);
    expect(auditLogger.verifyChain()).toMatchObject({ valid: true });

    const bundle = exportEvidenceBundle({
      projectRoot: cwd,
      outputDir: path.join(cwd, 'bundle'),
      workflowId,
      storage,
      bundleId: '01BUNDLE',
      createdAt: '2026-09-05T00:02:00.000Z',
    });
    expect(bundle.manifest.artifacts[0]?.metadata.type).toBe('HealingEvidence');
    expect(verifyEvidenceBundle(bundle.outputDir)).toMatchObject({ valid: true, artifactCount: 1 });
  });

  it('appends a final rerun verdict and supersedes the pending record', () => {
    const pending = recordHealingEvidence({
      projectRoot: cwd,
      workflowId,
      testFile: 'tests/login.spec.ts',
      fix,
      pageSnapshot: { url: 'https://example.test/login', html: '<button>Sign in</button>' },
      beforeContents,
      afterContents,
      validation,
      verdict: 'pending_reverification',
      storage,
      auditLogger,
      evidenceId: '01PENDING',
      createdAt: '2026-09-05T00:01:00.000Z',
    });
    expect(findPendingHealingEvidence({ projectRoot: cwd, workflowId, storage })).toEqual(
      pending.manifest,
    );
    expect(findLatestHealingEvidence({ projectRoot: cwd, workflowId, storage })).toEqual(
      pending.manifest,
    );

    const final = completeHealingEvidence({
      projectRoot: cwd,
      pending: pending.manifest,
      rerun: {
        runId: '01RUN',
        status: 'passed',
        passedCount: 1,
        failedCount: 0,
        flakyCount: 0,
        skippedCount: 0,
        durationMs: 850,
      },
      verdict: 'verified',
      rollback: { performed: false, restoredFileSha256: null },
      storage,
      auditLogger,
      evidenceId: '01FINAL',
      createdAt: '2026-09-05T00:03:00.000Z',
    });

    expect(final.manifest.supersedesEvidenceId).toBe('01PENDING');
    expect(final.manifest.reruns).toHaveLength(1);
    expect(final.manifest.verdict).toBe('verified');
    expect(findPendingHealingEvidence({ projectRoot: cwd, workflowId, storage })).toBeNull();
    expect(findLatestHealingEvidence({ projectRoot: cwd, workflowId, storage })).toEqual(
      final.manifest,
    );
    expect(new ArtifactsRepository(storage.db).listByWorkflow(workflowId)).toHaveLength(2);
  });

  it('reverses only the exact evidenced file and preserves later edits', () => {
    const testFile = path.join(cwd, 'tests', 'login.spec.ts');
    mkdirSync(path.dirname(testFile), { recursive: true });
    writeFileSync(testFile, afterContents);
    const pending = recordHealingEvidence({
      projectRoot: cwd,
      workflowId,
      testFile,
      fix,
      pageSnapshot: { url: 'https://example.test/login', html: '<button>Sign in</button>' },
      beforeContents,
      afterContents,
      validation,
      verdict: 'pending_reverification',
      storage,
      auditLogger,
    });

    expect(rollbackHealingPatch({ projectRoot: cwd, evidence: pending.manifest })).toEqual({
      performed: true,
      restoredFileSha256: pending.manifest.patch.beforeSha256,
    });
    expect(readFileSync(testFile, 'utf-8')).toBe(beforeContents);

    writeFileSync(testFile, `${afterContents}// user edit\n`);
    expect(rollbackHealingPatch({ projectRoot: cwd, evidence: pending.manifest })).toEqual({
      performed: false,
      reason: 'source_changed',
    });
    expect(readFileSync(testFile, 'utf-8')).toContain('// user edit');
  });

  it('removes the file when artifact persistence fails', () => {
    expect(() =>
      recordHealingEvidence({
        projectRoot: cwd,
        workflowId: ulid(),
        testFile: 'tests/login.spec.ts',
        fix,
        pageSnapshot: { url: 'https://example.test/login', html: '<button>Sign in</button>' },
        beforeContents,
        afterContents,
        validation,
        verdict: 'applied_unverified',
        storage,
        auditLogger,
        evidenceId: '01ORPHAN',
      }),
    ).toThrow(/persist healing evidence atomically/i);
    const healingRoot = path.join(cwd, '.qaira', 'healing');
    const files = readdirSync(healingRoot, { recursive: true }).filter((entry) =>
      String(entry).endsWith('.json'),
    );
    expect(files).toEqual([]);
  });

  it('rejects unsafe workflow and test paths', () => {
    const base = {
      projectRoot: cwd,
      workflowId,
      fix,
      pageSnapshot: { url: 'https://example.test/login', html: '<button>Sign in</button>' },
      beforeContents,
      afterContents,
      validation,
      verdict: 'applied_unverified' as const,
      storage,
      auditLogger,
    };
    expect(() =>
      recordHealingEvidence({ ...base, workflowId: '../escape', testFile: 'tests/a.ts' }),
    ).toThrow(/unsafe/i);
    expect(() => recordHealingEvidence({ ...base, testFile: '../outside.spec.ts' })).toThrow(
      /escapes the project/i,
    );
  });

  // macOS CI: tmpdir() is /var/folders/…, a symlink to /private/var/folders/…,
  // so an absolute test path named the project through the link and was
  // refused as "escaping" it. A junction reproduces that on Windows.
  it('accepts an absolute test path that reaches the project through a symlink', () => {
    const linkParent = mkdtempSync(path.join(tmpdir(), 'qaira-healing-link-'));
    const link = path.join(linkParent, 'project');
    symlinkSync(cwd, link, 'junction');
    try {
      const testFile = path.join(link, 'tests', 'login.spec.ts');
      mkdirSync(path.dirname(testFile), { recursive: true });
      writeFileSync(testFile, beforeContents);
      const base = {
        workflowId,
        fix,
        pageSnapshot: { url: 'https://example.test/login', html: '<button>Sign in</button>' },
        beforeContents,
        afterContents,
        validation,
        verdict: 'applied_unverified' as const,
        storage,
        auditLogger,
      };
      // The project named through the link, and by its real path.
      for (const projectRoot of [link, cwd]) {
        const record = recordHealingEvidence({ ...base, projectRoot, testFile });
        expect(record.manifest.testFile).toBe('tests/login.spec.ts');
      }
      // A link inside the project that leads out of it is still refused.
      const outside = mkdtempSync(path.join(tmpdir(), 'qaira-healing-outside-'));
      symlinkSync(outside, path.join(cwd, 'escape'), 'junction');
      writeFileSync(path.join(outside, 'x.spec.ts'), beforeContents);
      expect(() =>
        recordHealingEvidence({
          ...base,
          projectRoot: cwd,
          testFile: path.join(cwd, 'escape', 'x.spec.ts'),
        }),
      ).toThrow(/escapes the project/i);
      rmSync(path.join(cwd, 'escape'), { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    } finally {
      rmSync(linkParent, { recursive: true, force: true });
    }
  });

  it('rejects evidence contents that are not the exact proposed replacement', () => {
    expect(() =>
      recordHealingEvidence({
        projectRoot: cwd,
        workflowId,
        testFile: 'tests/login.spec.ts',
        fix,
        pageSnapshot: { url: 'https://example.test/login', html: '<button>Sign in</button>' },
        beforeContents,
        afterContents: `${afterContents}// unrelated change\n`,
        validation,
        verdict: 'applied_unverified',
        storage,
        auditLogger,
      }),
    ).toThrow(/one exact locator replacement/i);
  });
});
