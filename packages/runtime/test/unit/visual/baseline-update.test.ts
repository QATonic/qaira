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
import { Storage } from '../../../src/storage/db.js';
import {
  createBaselineUpdateKey,
  executeBaselineUpdate,
  type BaselineUpdateFaultPoint,
} from '../../../src/visual/baseline-update.js';

let cwd: string;
let storage: Storage;
let auditLogger: AuditLogger;
let workflowId: string;
let source: string;
let target: string;

beforeEach(() => {
  cwd = mkdtempSync(path.join(tmpdir(), 'qaira-baseline-update-'));
  storage = Storage.open(':memory:');
  auditLogger = new AuditLogger(storage.db);
  workflowId = ulid();
  const now = '2026-09-06T00:00:00.000Z';
  storage.db
    .prepare(
      `INSERT INTO workflows
        (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'snapshot', '{}', 'running', 'LITE', 'running', ?, ?)`,
    )
    .run(workflowId, now, now);
  source = path.join(cwd, '.qaira', 'runs', 'current.png');
  target = path.join(cwd, '.qaira', 'baselines', 'desktop', 'login.png');
  mkdirSync(path.dirname(source), { recursive: true });
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(source, 'NEW-BASELINE');
  writeFileSync(target, 'OLD-BASELINE');
});

afterEach(() => {
  storage.close();
  rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function execute(
  opts: {
    faultAt?: BaselineUpdateFaultPoint;
    onCommit?: () => void;
  } = {},
) {
  return executeBaselineUpdate({
    projectRoot: cwd,
    workflowId,
    baselineId: 'baseline-login-desktop',
    sourceId: 'diff-login-desktop',
    sourceImagePath: source,
    targetImagePath: target,
    actor: 'human',
    reason: 'approved visual change',
    sourceRevision: 'a'.repeat(40),
    storage,
    auditLogger,
    event: 'artifact.updated',
    eventPayload: {
      baselineId: 'baseline-login-desktop',
      diffId: 'diff-login-desktop',
    },
    commitDatabase: () => opts.onCommit?.(),
    ...(opts.faultAt !== undefined
      ? {
          faultInjector: (point: BaselineUpdateFaultPoint) => {
            if (point === opts.faultAt) throw new Error(`crash:${point}`);
          },
        }
      : {}),
  });
}

function keyedAudit() {
  return auditLogger.listEntries({ workflowId }).filter((entry) => {
    const payload = entry.payload as Record<string, unknown>;
    return typeof payload['idempotencyKey'] === 'string';
  });
}

describe('baseline update journal', () => {
  it('records exact lineage and replays a committed replacement without another mutation', () => {
    const commit = vi.fn();
    const first = execute({ onCommit: commit });
    const replay = execute({ onCommit: commit });

    expect(readFileSync(target, 'utf8')).toBe('NEW-BASELINE');
    expect(first.recovered).toBe(false);
    expect(replay).toEqual({ ...first, recovered: true });
    expect(commit).toHaveBeenCalledTimes(1);
    expect(first.previousSha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(first.previousImagePath).toMatch(/\.qaira\/baselines\/\.history/u);
    expect(existsSync(path.join(cwd, first.previousImagePath!))).toBe(true);
    expect(readFileSync(path.join(cwd, first.previousImagePath!), 'utf8')).toBe('OLD-BASELINE');

    const entries = keyedAudit();
    expect(entries.map((entry) => (entry.payload as Record<string, unknown>)['kind'])).toEqual([
      'baseline.update_prepared',
      'visual_baseline',
    ]);
    const committed = entries[1]!.payload as Record<string, unknown>;
    expect(committed).toMatchObject({
      actor: 'human',
      reason: 'approved visual change',
      sourceRevision: 'a'.repeat(40),
      previousSha256: first.previousSha256,
    });
  });

  it.each(['after_prepare', 'after_apply'] as const)(
    'recovers the exact staged bytes after a crash at %s',
    (faultAt) => {
      const commit = vi.fn();
      expect(() => execute({ faultAt, onCommit: commit })).toThrow(`crash:${faultAt}`);
      if (faultAt === 'after_prepare') expect(readFileSync(target, 'utf8')).toBe('OLD-BASELINE');
      else expect(readFileSync(target, 'utf8')).toBe('NEW-BASELINE');

      writeFileSync(source, 'LATER-UNRELATED-CAPTURE');
      const recovered = execute({ onCommit: commit });

      expect(recovered.recovered).toBe(true);
      expect(readFileSync(target, 'utf8')).toBe('NEW-BASELINE');
      expect(commit).toHaveBeenCalledTimes(1);
      expect(keyedAudit().filter((entry) => entry.event === 'artifact.updated')).toHaveLength(1);
    },
  );

  it('replays a commit completed before cleanup without repeating the database mutation', () => {
    const commit = vi.fn();
    expect(() => execute({ faultAt: 'after_commit', onCommit: commit })).toThrow(
      'crash:after_commit',
    );

    const recovered = execute({ onCommit: commit });

    expect(recovered.recovered).toBe(true);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(keyedAudit().filter((entry) => entry.event === 'artifact.updated')).toHaveLength(1);
  });

  it('refuses recovery when the immutable staged bytes are corrupted', () => {
    expect(() => execute({ faultAt: 'after_prepare' })).toThrow('crash:after_prepare');
    const recoveryDir = path.join(cwd, '.qaira', 'recovery', 'baseline-updates');
    const manifestName = readdirSync(recoveryDir).find((name) => name.endsWith('.json'));
    const manifest = JSON.parse(readFileSync(path.join(recoveryDir, manifestName!), 'utf8')) as {
      stagedImagePath: string;
    };
    writeFileSync(path.join(cwd, manifest.stagedImagePath), 'CORRUPTED');

    expect(() => execute()).toThrow(/prepared baseline image hash differs/i);
    expect(readFileSync(target, 'utf8')).toBe('OLD-BASELINE');
  });

  it('rejects a tampered journal path without touching the referenced file', () => {
    expect(() => execute({ faultAt: 'after_prepare' })).toThrow('crash:after_prepare');
    const recoveryDir = path.join(cwd, '.qaira', 'recovery', 'baseline-updates');
    const manifestName = readdirSync(recoveryDir).find((name) => name.endsWith('.json'))!;
    const manifestPath = path.join(recoveryDir, manifestName);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
    const victim = path.join(cwd, 'must-not-delete.txt');
    writeFileSync(victim, 'USER-DATA');
    manifest['stagedImagePath'] = victim;
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

    expect(() => execute()).toThrow(/outside its expected recovery path/i);
    expect(readFileSync(victim, 'utf8')).toBe('USER-DATA');
  });

  it('derives a stable key and separates different targets', () => {
    const input = {
      baselineId: 'b1',
      sourceId: 'd1',
      targetImagePath: target,
      sourceSha256: 'f'.repeat(64),
    };
    expect(createBaselineUpdateKey(input)).toBe(createBaselineUpdateKey(input));
    expect(createBaselineUpdateKey(input)).not.toBe(
      createBaselineUpdateKey({ ...input, targetImagePath: `${target}.other` }),
    );
  });
});
