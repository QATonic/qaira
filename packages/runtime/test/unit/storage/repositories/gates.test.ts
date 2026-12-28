import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type Gate, ulid } from '@qaira/shared';
import { Storage } from '../../../../src/storage/db.js';
import { GatesRepository } from '../../../../src/storage/repositories/gates.js';
import { WorkflowsRepository } from '../../../../src/storage/repositories/workflows.js';

let s: Storage;
let repo: GatesRepository;
let workflowId: string;

beforeEach(() => {
  s = Storage.open(':memory:');
  const workflows = new WorkflowsRepository(s.db);
  repo = new GatesRepository(s.db);
  workflowId = ulid();
  workflows.create({
    id: workflowId,
    command: 'test',
    args: {},
    state: 'design_gate',
    mode: 'FULL',
    status: 'blocked',
    blockedReason: 'awaiting_gate',
    cost: { tokens: 0, usdCents: 0 },
    createdAt: '2026-05-02T00:00:00Z',
    updatedAt: '2026-05-02T00:00:00Z',
    finishedAt: null,
  });
});

afterEach(() => {
  s.close();
});

function makeGate(overrides: Partial<Gate> = {}): Gate {
  return {
    id: ulid(),
    workflowId,
    skillId: 'design.web',
    gateType: 'design_review',
    riskLevel: 'HIGH',
    confidence: 0.71,
    requiredAction: 'review',
    status: 'pending',
    payload: { spec: { scenarios: 4 } },
    resolvedBy: null,
    resolutionReason: null,
    createdAt: '2026-05-02T00:00:00Z',
    resolvedAt: null,
    ...overrides,
  };
}

describe('GatesRepository', () => {
  it('create + findById round-trip', () => {
    const g = makeGate();
    repo.create(g);
    expect(repo.findById(g.id)).toEqual(g);
  });

  it('listPending filters by status, optionally by workflow', () => {
    repo.create(makeGate({ status: 'pending' }));
    repo.create(makeGate({ status: 'pending' }));
    repo.create(
      makeGate({
        status: 'approved',
        resolvedBy: 'reviewer',
        resolutionReason: 'ok',
        resolvedAt: '2026-05-02T00:01:00Z',
      }),
    );

    expect(repo.listPending()).toHaveLength(2);
    expect(repo.listPending(workflowId)).toHaveLength(2);
    expect(repo.listPending('other-wf')).toHaveLength(0);
  });

  it('resolve transitions a pending gate to approved', () => {
    const g = repo.create(makeGate());
    const resolved = repo.resolve(g.id, {
      status: 'approved',
      resolvedBy: 'reviewer',
      resolutionReason: 'looks good',
    });
    expect(resolved?.status).toBe('approved');
    expect(resolved?.resolvedBy).toBe('reviewer');
    expect(resolved?.resolutionReason).toBe('looks good');
    expect(resolved?.resolvedAt).toBeTruthy();
  });

  it('rejects invalid status via SQL CHECK', () => {
    expect(() =>
      s.db
        .prepare(
          `INSERT INTO gates
            (id, workflow_id, skill_id, gate_type, risk_level, confidence,
             required_action, status, payload_json, created_at)
           VALUES ('g', ?, 'design.web', 'design_review', 'HIGH', 0.7, 'review',
            'maybe', '{}', '2026-05-02T00:00:00Z')`,
        )
        .run(workflowId),
    ).toThrow();
  });
});
