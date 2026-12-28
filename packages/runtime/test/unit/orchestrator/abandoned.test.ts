import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import {
  ABANDONED_AFTER_MS,
  abandonWorkflow,
  isAbandoned,
  recoveryGuidance,
} from '../../../src/orchestrator/abandoned.js';
import { Storage } from '../../../src/storage/db.js';
import { GatesRepository } from '../../../src/storage/repositories/gates.js';
import { WorkflowsRepository } from '../../../src/storage/repositories/workflows.js';

const NOW = new Date('2026-10-17T12:00:00.000Z');
const LONG_AGO = new Date(NOW.getTime() - ABANDONED_AFTER_MS - 60_000).toISOString();
const RECENT = new Date(NOW.getTime() - 60_000).toISOString();

let storage: Storage;
let audit: AuditLogger;
beforeEach(() => {
  storage = Storage.open(':memory:');
  audit = new AuditLogger(storage.db);
});
afterEach(() => storage.close());

function seed(
  over: {
    status?: 'running' | 'blocked' | 'succeeded';
    updatedAt?: string;
    command?: string;
    state?: string;
  } = {},
): string {
  const id = ulid();
  new WorkflowsRepository(storage.db).create({
    id,
    command: over.command ?? 'test',
    args: {},
    state: (over.state ?? 'design') as never,
    mode: 'LITE',
    status: over.status ?? 'running',
    blockedReason: null,
    cost: { tokens: 0, usdCents: 0 },
    createdAt: '2026-10-17T09:00:00.000Z',
    updatedAt: over.updatedAt ?? LONG_AGO,
    finishedAt: null,
  });
  return id;
}

describe('isAbandoned', () => {
  it('flags a running workflow with no live lease and no recent progress', () => {
    expect(isAbandoned({ status: 'running', updatedAt: LONG_AGO }, null, NOW)).toBe(true);
    expect(isAbandoned({ status: 'running', updatedAt: LONG_AGO }, LONG_AGO, NOW)).toBe(true);
  });

  it('never flags recent progress, a live lease, or a non-running workflow', () => {
    expect(isAbandoned({ status: 'running', updatedAt: RECENT }, null, NOW)).toBe(false);
    const live = new Date(NOW.getTime() + 60_000).toISOString();
    expect(isAbandoned({ status: 'running', updatedAt: LONG_AGO }, live, NOW)).toBe(false);
    expect(isAbandoned({ status: 'blocked', updatedAt: LONG_AGO }, null, NOW)).toBe(false);
    expect(isAbandoned({ status: 'succeeded', updatedAt: LONG_AGO }, null, NOW)).toBe(false);
  });
});

describe('recoveryGuidance', () => {
  it('names the resume command for test and run, and re-running for the rest', () => {
    expect(recoveryGuidance({ id: 'W1', command: 'test', status: 'running' })).toBe(
      'Resume: qaira test --workflow W1 (or close it: qaira history --abandon W1)',
    );
    expect(recoveryGuidance({ id: 'W2', command: 'a11y', status: 'running' })).toMatch(
      /cannot resume; run it again/,
    );
    expect(recoveryGuidance({ id: 'W3', command: 'test', status: 'blocked' })).toMatch(
      /^Waiting for review: qaira review --workflow W3/,
    );
  });
});

describe('abandonWorkflow', () => {
  it('cancels an abandoned workflow, audits it and releases the lease', () => {
    const id = seed();
    const r = abandonWorkflow({ storage, auditLogger: audit, workflowId: id, now: NOW });
    expect(r.status).toBe('abandoned');
    const wf = new WorkflowsRepository(storage.db).findById(id)!;
    expect(wf).toMatchObject({ status: 'cancelled', state: 'cancelled' });
    expect(wf.blockedReason).toMatch(/^qaira\.workflow\.abandoned:/);
    expect(new WorkflowsRepository(storage.db).leaseExpiresAt(id)).toBeNull();
    const events = audit.listEntries({ workflowId: id }).map((e) => e.event);
    expect(events).toEqual(['workflow.state_changed', 'workflow.cancelled']);
    expect(audit.verifyChain().valid).toBe(true);
  });

  it('closes a workflow blocked at a gate and expires the pending gate', () => {
    const id = seed({ status: 'blocked', state: 'design_gate', updatedAt: RECENT });
    const gates = new GatesRepository(storage.db);
    gates.create({
      id: ulid(),
      workflowId: id,
      skillId: 'design.web',
      gateType: 'design_review',
      riskLevel: 'HIGH',
      confidence: 0.5,
      requiredAction: 'review',
      status: 'pending',
      payload: {},
      resolvedBy: null,
      resolutionReason: null,
      createdAt: RECENT,
      resolvedAt: null,
    });
    const r = abandonWorkflow({ storage, auditLogger: audit, workflowId: id, now: NOW });
    expect(r).toMatchObject({ status: 'abandoned', expiredGates: 1 });
    expect(gates.listPending(id)).toHaveLength(0);
  });

  it('refuses unknown, finished and still-active workflows', () => {
    expect(
      abandonWorkflow({ storage, auditLogger: audit, workflowId: 'NOPE', now: NOW }).status,
    ).toBe('not_found');
    const done = seed({ status: 'succeeded' });
    expect(
      abandonWorkflow({ storage, auditLogger: audit, workflowId: done, now: NOW }).status,
    ).toBe('finished');
    const active = seed({ updatedAt: RECENT });
    expect(
      abandonWorkflow({ storage, auditLogger: audit, workflowId: active, now: NOW }).status,
    ).toBe('active');
    expect(new WorkflowsRepository(storage.db).findById(active)!.status).toBe('running');
  });
});
