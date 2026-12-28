import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid, type Workflow } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import { Storage } from '../../../src/storage/db.js';
import { VisualBaselinesRepository } from '../../../src/storage/repositories/visual-baselines.js';
import { WorkflowsRepository } from '../../../src/storage/repositories/workflows.js';
import {
  importBaselinesFromManifest,
  writeBaselineManifest,
} from '../../../src/visual/baseline-manifest.js';

let root: string;
let storage: Storage;

function workflow(): string {
  const now = '2026-11-30T00:00:00.000Z';
  const w: Workflow = {
    id: ulid(),
    command: 'snapshot',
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
  new WorkflowsRepository(storage.db).create(w);
  return w.id;
}

function seedBaseline(name: string, viewport: string): void {
  const imagePath = `.qaira/baselines/${viewport}/${name}.png`;
  mkdirSync(path.join(root, '.qaira', 'baselines', viewport), { recursive: true });
  writeFileSync(path.join(root, imagePath), `png:${name}:${viewport}`);
  new VisualBaselinesRepository(storage.db).create({
    id: ulid(),
    snapshotId: `snap-${name}`,
    name,
    route: `/${name}`,
    state: null,
    viewport,
    imagePath,
    approvedAt: '2026-11-30T00:00:00.000Z',
    approvedBy: 'human',
    workflowId: workflow(),
  });
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'qaira-baseline-manifest-'));
  mkdirSync(path.join(root, '.qaira'), { recursive: true });
  storage = Storage.open(':memory:');
});
afterEach(() => {
  storage.close();
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('visual baseline manifest', () => {
  it('writes a sorted manifest with no machine-local ids', () => {
    seedBaseline('home', 'desktop');
    seedBaseline('cart', 'mobile');
    writeBaselineManifest({ projectRoot: root, storage });
    const text = readFileSync(path.join(root, '.qaira', 'baselines', 'manifest.json'), 'utf-8');
    const manifest = JSON.parse(text) as { baselines: Array<Record<string, unknown>> };
    expect(manifest.baselines.map((b) => b['name'])).toEqual(['cart', 'home']);
    expect(text).not.toMatch(/workflowId|"id"/);
  });

  it('rebuilds missing rows in a fresh database as one audited import, once', () => {
    seedBaseline('home', 'desktop');
    writeBaselineManifest({ projectRoot: root, storage });
    storage.close();

    // A teammate's clone: the committed images and manifest, an empty database.
    storage = Storage.open(':memory:');
    const audit = new AuditLogger(storage.db, { auditKey: null });
    const first = importBaselinesFromManifest({ projectRoot: root, storage, auditLogger: audit });
    expect(first).toMatchObject({ imported: 1, skipped: [] });
    const rows = new VisualBaselinesRepository(storage.db).list();
    expect(rows).toEqual([
      expect.objectContaining({
        name: 'home',
        viewport: 'desktop',
        imagePath: '.qaira/baselines/desktop/home.png',
        workflowId: first.workflowId,
      }),
    ]);
    expect(audit.listEntries({ event: 'artifact.created' })).toHaveLength(1);
    expect(audit.verifyChain()).toMatchObject({ valid: true });

    expect(
      importBaselinesFromManifest({ projectRoot: root, storage, auditLogger: audit }),
    ).toMatchObject({ imported: 0 });
  });

  it('skips entries whose image is missing or outside .qaira/baselines', () => {
    mkdirSync(path.join(root, '.qaira', 'baselines'), { recursive: true });
    writeFileSync(path.join(root, 'secret.txt'), 'not a baseline');
    writeFileSync(
      path.join(root, '.qaira', 'baselines', 'manifest.json'),
      JSON.stringify({
        schemaVersion: 1,
        kind: 'qaira.visual-baselines',
        baselines: [
          {
            snapshotId: 's',
            name: 'escape',
            route: '/',
            state: null,
            viewport: 'desktop',
            imagePath: '.qaira/baselines/../../secret.txt',
            approvedAt: 'now',
            approvedBy: null,
          },
          {
            snapshotId: 's',
            name: 'gone',
            route: '/',
            state: null,
            viewport: 'desktop',
            imagePath: '.qaira/baselines/desktop/gone.png',
            approvedAt: 'now',
            approvedBy: null,
          },
        ],
      }),
    );
    const audit = new AuditLogger(storage.db, { auditKey: null });
    const result = importBaselinesFromManifest({ projectRoot: root, storage, auditLogger: audit });
    expect(result.imported).toBe(0);
    expect(result.skipped.map((s) => s.name)).toEqual(['escape', 'gone']);
    expect(new VisualBaselinesRepository(storage.db).list()).toEqual([]);
  });

  it('reports an invalid manifest instead of throwing, and is a no-op without one', () => {
    const audit = new AuditLogger(storage.db, { auditKey: null });
    expect(importBaselinesFromManifest({ projectRoot: root, storage, auditLogger: audit })).toEqual(
      { imported: 0, skipped: [] },
    );
    mkdirSync(path.join(root, '.qaira', 'baselines'), { recursive: true });
    writeFileSync(path.join(root, '.qaira', 'baselines', 'manifest.json'), '{"nope":1}');
    const bad = importBaselinesFromManifest({ projectRoot: root, storage, auditLogger: audit });
    expect(bad.imported).toBe(0);
    expect(bad.skipped[0]?.reason).toContain('not a valid baseline manifest');
  });
});
