import { generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ulid, type Workflow } from '@qaira/shared';
import { AuditLogger } from '../../../src/audit/audit-logger.js';
import { evaluateGate } from '../../../src/gates/engine.js';
import { runGateEngine } from '../../../src/orchestrator/state-handlers/helpers.js';
import type { HandlerDeps } from '../../../src/orchestrator/state-handlers/types.js';
import { gateProposal } from '../../../src/review/proposals.js';
import {
  decideReview,
  openReview,
  proposalHash,
  recordReviewDecision,
  verifyReviewRecords,
} from '../../../src/review/review-records.js';
import { Storage } from '../../../src/storage/db.js';
import { GatesRepository } from '../../../src/storage/repositories/gates.js';
import { ReviewRecordsRepository } from '../../../src/storage/repositories/review-records.js';
import { WorkflowsRepository } from '../../../src/storage/repositories/workflows.js';

let storage: Storage;
let audit: AuditLogger;
let reviews: ReviewRecordsRepository;
let workflowId: string;

beforeEach(() => {
  storage = Storage.open(':memory:');
  audit = new AuditLogger(storage.db);
  reviews = new ReviewRecordsRepository(storage.db);
  workflowId = ulid();
  storage.db
    .prepare(
      `INSERT INTO workflows (id, command, args_json, state, mode, status, created_at, updated_at)
       VALUES (?, 'test', '{}', 'design_gate', 'LITE', 'running', ?, ?)`,
    )
    .run(workflowId, '2026-10-17T00:00:00Z', '2026-10-17T00:00:00Z');
});

afterEach(() => {
  storage.close();
});

const open = (proposal: unknown, subjectId = 'subject-1') =>
  openReview({ storage, workflowId, kind: 'heal', subjectId, summary: 'fix', proposal });

const pem = (k: { export: (o: object) => string | Buffer }, type: string): string =>
  k.export({ type, format: 'pem' }).toString();

describe('review records', () => {
  it('reuses the record for the same proposal and supersedes it for a changed one', () => {
    const first = open({ locator: 'a', file: 'x' });
    expect(first.status).toBe('pending');
    expect(first.proposalHash).toBe(proposalHash({ file: 'x', locator: 'a' }));
    // Key order does not make a new version.
    expect(open({ file: 'x', locator: 'a' }).id).toBe(first.id);

    const second = open({ locator: 'b', file: 'x' });
    expect(second.id).not.toBe(first.id);
    expect(reviews.findById(first.id)?.supersededAt).not.toBeNull();
    expect(reviews.listPending().map((r) => r.id)).toEqual([second.id]);
  });

  it('binds a decision to the proposal version and audits it', () => {
    const record = open({ locator: 'a' });
    const result = decideReview({
      storage,
      auditLogger: audit,
      recordId: record.id,
      decision: 'approved',
      decidedBy: 'human',
      actor: 'human',
      reason: 'looks right',
      currentProposal: { locator: 'a' },
    });
    expect(result.ok).toBe(true);
    const decided = reviews.findById(record.id)!;
    expect(decided).toMatchObject({
      status: 'approved',
      decidedBy: 'human',
      reason: 'looks right',
    });
    const entry = audit.listEntries({ event: 'review.decided' })[0]!;
    expect(entry.payload).toMatchObject({
      recordId: record.id,
      decision: 'approved',
      proposalHash: record.proposalHash,
      signed: false,
    });
    expect(verifyReviewRecords({ storage, auditLogger: audit })).toEqual({
      checked: 1,
      signed: 0,
      problems: [],
    });
    // A decision is final.
    expect(
      decideReview({
        storage,
        auditLogger: audit,
        recordId: record.id,
        decision: 'rejected',
        decidedBy: 'human',
        actor: 'human',
      }),
    ).toMatchObject({ ok: false, reason: 'already_decided' });
  });

  it('refuses a decision when the proposal changed, and supersedes the record', () => {
    const record = open({ locator: 'a', fileSha256: '1' });
    const result = decideReview({
      storage,
      auditLogger: audit,
      recordId: record.id,
      decision: 'approved',
      decidedBy: 'human',
      actor: 'human',
      currentProposal: { locator: 'a', fileSha256: '2' },
    });
    expect(result).toMatchObject({ ok: false, reason: 'proposal_changed' });
    expect(reviews.findById(record.id)).toMatchObject({ status: 'pending' });
    expect(reviews.findById(record.id)?.supersededAt).not.toBeNull();
    expect(reviews.listPending()).toEqual([]);
    expect(audit.listEntries({ event: 'review.decided' })).toEqual([]);
  });

  it('keeps decided records immutable and never deletes them', () => {
    const record = recordReviewDecision({
      storage,
      auditLogger: audit,
      workflowId,
      kind: 'visual',
      subjectId: 'diff-1',
      summary: 'visual',
      proposal: { image: '1' },
      decision: 'rejected',
      decidedBy: 'human',
      actor: 'human',
    });
    expect(() =>
      storage.db
        .prepare("UPDATE review_records SET status = 'approved' WHERE id = ?")
        .run(record.id),
    ).toThrow(/already decided/u);
    expect(() =>
      storage.db.prepare('DELETE FROM review_records WHERE id = ?').run(record.id),
    ).toThrow(/kept/u);
    // Superseding (once) is the one allowed change.
    reviews.supersede(record.id, '2026-10-17T01:00:00Z');
    expect(reviews.findById(record.id)?.supersededAt).toBe('2026-10-17T01:00:00Z');
    // Idempotent for the same proposal once decided.
    const again = recordReviewDecision({
      storage,
      auditLogger: audit,
      workflowId,
      kind: 'visual',
      subjectId: 'diff-2',
      summary: 'visual',
      proposal: { image: '1' },
      decision: 'approved',
      decidedBy: 'human',
      actor: 'human',
    });
    expect(
      recordReviewDecision({
        storage,
        auditLogger: audit,
        workflowId,
        kind: 'visual',
        subjectId: 'diff-2',
        summary: 'visual',
        proposal: { image: '1' },
        decision: 'rejected',
        decidedBy: 'human',
        actor: 'human',
      }).id,
    ).toBe(again.id);
    expect(reviews.findById(again.id)?.status).toBe('approved');
  });

  it('signs decisions and reports a bad signature, a missing one, and a changed row', () => {
    const signer = generateKeyPairSync('ed25519');
    const other = generateKeyPairSync('ed25519');
    const record = recordReviewDecision({
      storage,
      auditLogger: audit,
      workflowId,
      kind: 'heal',
      subjectId: 'wf',
      summary: 'fix',
      proposal: { locator: 'a' },
      decision: 'approved',
      decidedBy: 'human',
      actor: 'human',
      signing: { privateKey: pem(signer.privateKey, 'pkcs8'), keyId: 'team-key' },
    });
    expect(record.signature).not.toBeNull();
    expect(record.signatureKeyId).toBe('team-key');
    const verify = (publicKey?: string, requireSignature = false) =>
      verifyReviewRecords({
        storage,
        auditLogger: audit,
        ...(publicKey !== undefined ? { publicKey } : {}),
        requireSignature,
      });
    expect(verify(pem(signer.publicKey, 'spki'))).toEqual({ checked: 1, signed: 1, problems: [] });
    expect(verify(pem(other.publicKey, 'spki')).problems.map((p) => p.kind)).toEqual([
      'signature_invalid',
    ]);

    recordReviewDecision({
      storage,
      auditLogger: audit,
      workflowId,
      kind: 'heal',
      subjectId: 'wf-2',
      summary: 'fix',
      proposal: { locator: 'b' },
      decision: 'rejected',
      decidedBy: 'human',
      actor: 'human',
    });
    expect(verify(pem(signer.publicKey, 'spki'), true).problems.map((p) => p.kind)).toEqual([
      'signature_missing',
    ]);

    // Someone bypasses the trigger and flips the decision.
    storage.db.exec('DROP TRIGGER review_records_decided_immutable');
    storage.db.prepare("UPDATE review_records SET status = 'rejected' WHERE id = ?").run(record.id);
    expect(verify().problems.map((p) => p.kind)).toEqual(['record_modified']);
  });
});

describe('gate review records', () => {
  it('opens a record bound to the gated output, and records a --yes approval', () => {
    const gatesRepo = new GatesRepository(storage.db);
    const output = { designSpec: { featureName: 'login', scenarios: [1, 2] } };
    const decision = evaluateGate({
      workflowId,
      skillId: 'design.web',
      gateType: 'design_review',
      phase: 'DESIGN',
      mode: 'FULL',
      riskLevel: 'HIGH',
      confidence: 0.5,
      payload: { featureName: 'login', scenarioCount: 2 },
      proposal: output,
      storage,
      gatesRepo,
      auditLogger: audit,
      nonInteractive: true,
      autoExpireOnTimeout: 'auto_approve',
      approvedBy: '--yes',
    });
    expect(decision.kind).toBe('pass');
    const [gate] = gatesRepo.listAllForWorkflow(workflowId);
    const record = reviews.currentForSubject('gate', gate!.id)!;
    expect(record).toMatchObject({
      kind: 'gate',
      status: 'approved',
      decidedBy: 'user:--yes',
      summary: 'Design review: login (2 scenarios)',
      proposalHash: proposalHash(gateProposal('design_review', 'design.web', output)),
    });
  });

  it('drops an approval when the gated output changed, and blocks for review again', () => {
    const gatesRepo = new GatesRepository(storage.db);
    const workflow = new WorkflowsRepository(storage.db).findById(workflowId) as Workflow;
    const deps = (output: unknown): HandlerDeps =>
      ({
        workflow: { ...workflow, mode: 'FULL' },
        prior: { 'design.web': output },
        args: {},
        auditLogger: audit,
        gatesRepo,
        storage,
      }) as unknown as HandlerDeps;
    const run = (output: unknown) =>
      runGateEngine({
        deps: deps(output),
        gateType: 'design_review',
        triggeringSkill: 'design.web',
        phase: 'DESIGN',
        output,
        nextStateOnPass: 'writing',
      });

    const v1 = { designSpec: { featureName: 'login', scenarios: [1] } };
    expect(run(v1).blocked).toBeDefined();
    const [gate] = gatesRepo.listPending(workflowId);
    const record = reviews.currentForSubject('gate', gate!.id)!;
    gatesRepo.resolve(gate!.id, {
      status: 'approved',
      resolvedBy: 'human',
      resolutionReason: 'ok',
    });
    decideReview({
      storage,
      auditLogger: audit,
      recordId: record.id,
      decision: 'approved',
      decidedBy: 'human',
      actor: 'human',
    });

    // Same output: the approval holds.
    expect(run(v1).nextState).toBe('writing');

    // Changed output: the approval no longer applies; a new gate blocks.
    const v2 = { designSpec: { featureName: 'login', scenarios: [1, 2, 3] } };
    expect(run(v2).blocked).toBeDefined();
    expect(reviews.findById(record.id)?.supersededAt).not.toBeNull();
    const pending = gatesRepo.listPending(workflowId);
    expect(pending).toHaveLength(1);
    expect(pending[0]!.id).not.toBe(gate!.id);
    expect(reviews.currentForSubject('gate', pending[0]!.id)?.proposalHash).toBe(
      proposalHash(gateProposal('design_review', 'design.web', v2)),
    );
    expect(
      audit
        .listEntries({ workflowId, event: 'gate.evaluated' })
        .some((e) => (e.payload as Record<string, unknown>)['decision'] === 'approval_invalidated'),
    ).toBe(true);
  });
});
