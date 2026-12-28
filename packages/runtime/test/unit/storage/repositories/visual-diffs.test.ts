import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type VisualDiff, type VisualDiffClassification, ulid } from '@qaira/shared';
import { Storage } from '../../../../src/storage/db.js';
import { VisualBaselinesRepository } from '../../../../src/storage/repositories/visual-baselines.js';
import { VisualDiffsRepository } from '../../../../src/storage/repositories/visual-diffs.js';
import { WorkflowsRepository } from '../../../../src/storage/repositories/workflows.js';

let s: Storage;
let repo: VisualDiffsRepository;
let workflowId: string;
let baselineId: string;

beforeEach(() => {
  s = Storage.open(':memory:');
  const workflows = new WorkflowsRepository(s.db);
  const baselines = new VisualBaselinesRepository(s.db);
  repo = new VisualDiffsRepository(s.db);

  workflowId = ulid();
  workflows.create({
    id: workflowId,
    command: 'snapshot',
    args: {},
    state: 'completed',
    mode: 'LITE',
    status: 'succeeded',
    blockedReason: null,
    cost: { tokens: 0, usdCents: 0 },
    createdAt: '2026-05-02T00:00:00Z',
    updatedAt: '2026-05-02T00:00:00Z',
    finishedAt: '2026-05-02T00:00:01Z',
  });

  baselineId = ulid();
  baselines.create({
    id: baselineId,
    snapshotId: 'V1',
    name: 'signup-empty',
    route: '/signup',
    state: null,
    viewport: 'desktop',
    imagePath: 'a.png',
    approvedAt: '2026-05-02T00:00:00Z',
    approvedBy: 'auto',
    workflowId,
  });
});

afterEach(() => {
  s.close();
});

function makeDiff(overrides: Partial<VisualDiff> = {}): VisualDiff {
  return {
    id: ulid(),
    workflowId,
    baselineId,
    currentImagePath: 'current.png',
    diffImagePath: 'diff.png',
    pixelsChanged: 100,
    percentageChanged: 0.4,
    classification: null,
    status: 'pending',
    createdAt: '2026-05-02T00:00:00Z',
    resolvedAt: null,
    ...overrides,
  };
}

describe('VisualDiffsRepository', () => {
  it('create + findById round-trip with null classification', () => {
    const d = makeDiff();
    repo.create(d);
    expect(repo.findById(d.id)).toEqual(d);
  });

  it('listPending filters by workflow when supplied', () => {
    repo.create(makeDiff());
    repo.create(makeDiff());
    expect(repo.listPending()).toHaveLength(2);
    expect(repo.listPending(workflowId)).toHaveLength(2);
    expect(repo.listPending('other-wf')).toHaveLength(0);
  });

  it('setClassification persists and is round-tripped', () => {
    const d = repo.create(makeDiff());
    const cls: VisualDiffClassification = {
      verdict: 'intentional',
      confidence: 0.92,
      reasoning: 'header padding',
      affectedAreas: ['top'],
      suggestedAction: 'auto_update_baseline',
    };
    const updated = repo.setClassification(d.id, cls);
    expect(updated?.classification).toEqual(cls);
  });

  it('resolve transitions status and timestamps it', () => {
    const d = repo.create(makeDiff());
    const resolved = repo.resolve(d.id, 'approved');
    expect(resolved?.status).toBe('approved');
    expect(resolved?.resolvedAt).toBeTruthy();
  });

  it('rejects invalid status via SQL CHECK', () => {
    expect(() =>
      s.db
        .prepare(
          `INSERT INTO visual_diffs
            (id, workflow_id, baseline_id, current_image_path, diff_image_path,
             pixels_changed, percentage_changed, status, created_at)
           VALUES ('d', ?, ?, 'a.png', 'b.png', 1, 0.1, 'maybe', '2026-05-02T00:00:00Z')`,
        )
        .run(workflowId, baselineId),
    ).toThrow();
  });
});
