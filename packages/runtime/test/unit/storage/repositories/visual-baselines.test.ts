import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type VisualBaseline, ulid } from '@qaira/shared';
import { Storage } from '../../../../src/storage/db.js';
import { VisualBaselinesRepository } from '../../../../src/storage/repositories/visual-baselines.js';
import { WorkflowsRepository } from '../../../../src/storage/repositories/workflows.js';

let s: Storage;
let repo: VisualBaselinesRepository;
let workflowId: string;

beforeEach(() => {
  s = Storage.open(':memory:');
  const workflows = new WorkflowsRepository(s.db);
  repo = new VisualBaselinesRepository(s.db);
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
});

afterEach(() => {
  s.close();
});

function makeBaseline(overrides: Partial<VisualBaseline> = {}): VisualBaseline {
  return {
    id: ulid(),
    snapshotId: 'V1',
    name: 'signup-empty',
    route: '/signup',
    state: null,
    viewport: 'desktop',
    imagePath: '.qaira/baselines/desktop/signup-empty.png',
    approvedAt: '2026-05-02T00:00:00Z',
    approvedBy: 'auto',
    workflowId,
    ...overrides,
  };
}

describe('VisualBaselinesRepository', () => {
  it('create + findById + findByNameViewport + list', () => {
    const b = makeBaseline();
    repo.create(b);

    expect(repo.findById(b.id)).toEqual(b);
    expect(repo.findByNameViewport('signup-empty', 'desktop')?.id).toBe(b.id);
    expect(repo.findByNameViewport('signup-empty', 'mobile')).toBeNull();

    repo.create(makeBaseline({ viewport: 'mobile' }));
    expect(repo.list()).toHaveLength(2);
  });

  it('updateImage replaces image_path and refreshes approval metadata', () => {
    const b = repo.create(makeBaseline());
    const updated = repo.updateImage(b.id, {
      imagePath: '.qaira/baselines/desktop/signup-empty.v2.png',
      approvedAt: '2026-05-02T00:01:00Z',
      approvedBy: 'reviewer',
    });
    expect(updated?.imagePath).toContain('v2');
    expect(updated?.approvedBy).toBe('reviewer');
    expect(updated?.approvedAt).toBe('2026-05-02T00:01:00Z');
  });

  it('rejects insertion when workflow does not exist (FK)', () => {
    expect(() => repo.create(makeBaseline({ workflowId: 'nope' }))).toThrow();
  });

  it('UNIQUE(name, viewport): a duplicate create is rejected at the DB level', () => {
    repo.create(makeBaseline({ name: 'home', viewport: 'desktop' }));
    expect(() => repo.create(makeBaseline({ name: 'home', viewport: 'desktop' }))).toThrow();
  });

  it('upsert replaces the existing baseline in place (no duplicate row, id preserved)', () => {
    const first = repo.create(makeBaseline({ name: 'home', viewport: 'desktop' }));
    const replaced = repo.upsert(
      makeBaseline({
        name: 'home',
        viewport: 'desktop',
        imagePath: '.qaira/baselines/desktop/home-v2.png',
        approvedAt: '2026-05-02T00:09:00Z',
      }),
    );
    // Same (name, viewport) → updated in place, original id kept.
    expect(replaced.id).toBe(first.id);
    expect(repo.list()).toHaveLength(1);
    expect(repo.findByNameViewport('home', 'desktop')?.imagePath).toContain('home-v2');
  });

  it('upsert inserts when no baseline exists for (name, viewport)', () => {
    const b = repo.upsert(makeBaseline({ name: 'fresh', viewport: 'mobile' }));
    expect(repo.findByNameViewport('fresh', 'mobile')?.id).toBe(b.id);
  });
});
