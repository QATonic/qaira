import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid } from '@qaira/shared';
import type { Workflow } from '@qaira/shared';
import { Storage } from '../../../../src/storage/db.js';
import { WorkflowsRepository } from '../../../../src/storage/repositories/workflows.js';

let s: Storage;
let repo: WorkflowsRepository;

beforeEach(() => {
  s = Storage.open(':memory:');
  repo = new WorkflowsRepository(s.db);
});

afterEach(() => {
  s.close();
});

function makeWorkflow(overrides: Partial<Workflow> = {}): Workflow {
  return {
    id: ulid(),
    command: 'test',
    args: { description: 'user signs up' },
    state: 'created',
    mode: 'LITE',
    status: 'running',
    blockedReason: null,
    cost: { tokens: 0, usdCents: 0 },
    createdAt: '2026-05-02T00:00:00Z',
    updatedAt: '2026-05-02T00:00:00Z',
    finishedAt: null,
    ...overrides,
  };
}

describe('WorkflowsRepository', () => {
  it('create + findById round-trip', () => {
    const w = makeWorkflow();
    repo.create(w);
    const got = repo.findById(w.id);
    expect(got).toEqual(w);
  });

  it('findById returns null when missing', () => {
    expect(repo.findById('does-not-exist')).toBeNull();
  });

  it('list with status filter and limit', () => {
    repo.create(makeWorkflow({ status: 'running' }));
    repo.create(makeWorkflow({ status: 'succeeded' }));
    repo.create(makeWorkflow({ status: 'succeeded' }));

    expect(repo.list({ status: 'succeeded' })).toHaveLength(2);
    expect(repo.list({ status: 'running' })).toHaveLength(1);
    expect(repo.list({ limit: 1 })).toHaveLength(1);
    expect(repo.list()).toHaveLength(3);
  });

  it('update mutates supplied fields and refreshes updatedAt', () => {
    const w = makeWorkflow({ state: 'created' });
    repo.create(w);

    const updated = repo.update(w.id, {
      state: 'design',
      status: 'blocked',
      blockedReason: 'awaiting_gate',
      costTokens: 100,
      costUsdCents: 1,
      finishedAt: null,
    });
    expect(updated?.state).toBe('design');
    expect(updated?.status).toBe('blocked');
    expect(updated?.blockedReason).toBe('awaiting_gate');
    expect(updated?.cost.tokens).toBe(100);
    expect(updated?.updatedAt).not.toBe(w.updatedAt);
  });

  it('update with no patch fields is a no-op', () => {
    const w = makeWorkflow();
    repo.create(w);
    const result = repo.update(w.id, {});
    expect(result?.id).toBe(w.id);
    expect(result?.state).toBe(w.state);
  });

  it('rejects invalid input via Zod (unknown state)', () => {
    expect(() => repo.create(makeWorkflow({ state: 'done' as never }))).toThrow();
  });

  it('round-trips args object correctly', () => {
    const args = { foo: 'bar', nested: { n: 1 }, arr: [1, 2, 3] };
    const w = makeWorkflow({ args });
    repo.create(w);
    expect(repo.findById(w.id)?.args).toEqual(args);
  });
});

describe('WorkflowsRepository — execution lease', () => {
  const T0 = '2026-05-02T00:00:00.000Z';
  const T_PLUS_5M = '2026-05-02T00:05:00.000Z';
  const T_PLUS_6M = '2026-05-02T00:06:00.000Z';

  it('first acquire succeeds; a second owner is refused while the lease is live', () => {
    const w = makeWorkflow();
    repo.create(w);
    expect(repo.acquireLease(w.id, 'owner-A', T0, T_PLUS_5M)).toBe(true);
    // Different owner, before expiry → refused.
    expect(repo.acquireLease(w.id, 'owner-B', T0, T_PLUS_5M)).toBe(false);
  });

  it('the same owner can re-acquire (idempotent resume)', () => {
    const w = makeWorkflow();
    repo.create(w);
    expect(repo.acquireLease(w.id, 'owner-A', T0, T_PLUS_5M)).toBe(true);
    expect(repo.acquireLease(w.id, 'owner-A', T0, T_PLUS_5M)).toBe(true);
  });

  it('a new owner CAN acquire once the prior lease has expired (crashed runner)', () => {
    const w = makeWorkflow();
    repo.create(w);
    repo.acquireLease(w.id, 'owner-A', T0, T_PLUS_5M);
    // Now is past expiry → owner-B claims it.
    expect(repo.acquireLease(w.id, 'owner-B', T_PLUS_6M, '2026-05-02T00:11:00.000Z')).toBe(true);
  });

  it('release frees the lease for any owner', () => {
    const w = makeWorkflow();
    repo.create(w);
    repo.acquireLease(w.id, 'owner-A', T0, T_PLUS_5M);
    repo.releaseLease(w.id, 'owner-A', T0);
    expect(repo.acquireLease(w.id, 'owner-B', T0, T_PLUS_5M)).toBe(true);
  });

  it('renew extends the expiry so a still-live lease stays held', () => {
    const w = makeWorkflow();
    repo.create(w);
    repo.acquireLease(w.id, 'owner-A', T0, T_PLUS_5M);
    // Heartbeat pushes expiry out to +11m.
    repo.renewLease(w.id, 'owner-A', T_PLUS_5M, '2026-05-02T00:11:00.000Z');
    // At +6m the lease is still live → owner-B refused.
    expect(repo.acquireLease(w.id, 'owner-B', T_PLUS_6M, '2026-05-02T00:12:00.000Z')).toBe(false);
  });
});
