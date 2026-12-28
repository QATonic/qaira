/**
 * Unified review records (v0.6): one record per reviewable proposal (a gate,
 * a queued locator heal, a visual diff), bound to the SHA-256 of the exact
 * proposal the reviewer saw. Roadmap §6.10: every decision is linked to the
 * exact proposal version, and a changed proposal invalidates prior approval.
 *
 * Decisions are appended to the hash-chained audit log (`review.decided`, with
 * the decision's own hash) and signed with the evidence key when signing is
 * configured; `verifyReviewRecords` checks both.
 */
import { createHash } from 'node:crypto';
import { ulid, type ReviewKind, type ReviewRecord } from '@qaira/shared';
import type { AuditLogger } from '../audit/audit-logger.js';
import { canonicalize } from '../audit/canonicalize.js';
import {
  signEvidenceManifest,
  verifyEvidenceManifestSignature,
  type EvidenceSigningKeyInput,
} from '../evidence/signing.js';
import type { Storage } from '../storage/db.js';
import { ReviewRecordsRepository } from '../storage/repositories/review-records.js';

/** Ed25519 key used to sign decisions (the evidence-signing key). */
export type ReviewSigning = { privateKey: EvidenceSigningKeyInput; keyId?: string };

const sha256 = (text: string | Uint8Array): string =>
  createHash('sha256').update(text).digest('hex');

/** SHA-256 of a proposal's canonical JSON: the version a decision is bound to. */
export function proposalHash(proposal: unknown): string {
  return sha256(canonicalize(proposal ?? null));
}

/** The canonical bytes a decision's signature and audit hash cover. */
export function reviewDecisionBytes(record: ReviewRecord): Buffer {
  return Buffer.from(
    canonicalize({
      recordId: record.id,
      workflowId: record.workflowId,
      kind: record.kind,
      subjectId: record.subjectId,
      proposalHash: record.proposalHash,
      status: record.status,
      decidedBy: record.decidedBy,
      reason: record.reason,
      decidedAt: record.decidedAt,
    }),
  );
}

/**
 * Open (or reuse) the current record for a subject. The same proposal reuses
 * the current record, whatever its status; a different proposal supersedes it
 * (dropping any approval) and opens a new pending record.
 */
export function openReview(opts: {
  storage: Storage;
  workflowId: string;
  kind: ReviewKind;
  subjectId: string;
  summary: string;
  proposal: unknown;
  now?: Date;
}): ReviewRecord {
  const repo = new ReviewRecordsRepository(opts.storage.db);
  const hash = proposalHash(opts.proposal);
  const at = (opts.now ?? new Date()).toISOString();
  return opts.storage.db.transaction(() => {
    const current = repo.currentForSubject(opts.kind, opts.subjectId);
    if (current !== null && current.proposalHash === hash) return current;
    if (current !== null) repo.supersede(current.id, at);
    return repo.insert({
      id: ulid(),
      workflowId: opts.workflowId,
      kind: opts.kind,
      subjectId: opts.subjectId,
      summary: opts.summary,
      // Stored as the canonical JSON the hash covers.
      proposal: JSON.parse(canonicalize(opts.proposal ?? null)) as unknown,
      proposalHash: hash,
      status: 'pending',
      decidedBy: null,
      reason: null,
      decidedAt: null,
      signature: null,
      signatureKeyId: null,
      supersededAt: null,
      createdAt: at,
    });
  })();
}

export type DecideReviewResult =
  | { ok: true; record: ReviewRecord }
  | {
      ok: false;
      /** proposal_changed: the proposal now differs from the reviewed one (record superseded). */
      reason: 'not_found' | 'already_decided' | 'superseded' | 'proposal_changed';
      record: ReviewRecord | null;
    };

/**
 * Decide a pending record. With `currentProposal`, the decision is refused
 * (and the record superseded) when the proposal changed since it was opened,
 * so an approval can never apply to a version nobody reviewed.
 *
 * @param opts.decidedBy Who decided: `human`, `user:--auto`, `system:auto-apply`, …
 */
export function decideReview(opts: {
  storage: Storage;
  auditLogger: AuditLogger;
  recordId: string;
  decision: 'approved' | 'rejected';
  decidedBy: string;
  actor: 'human' | 'system';
  reason?: string | null;
  currentProposal?: unknown;
  signing?: ReviewSigning;
  now?: Date;
}): DecideReviewResult {
  const repo = new ReviewRecordsRepository(opts.storage.db);
  const at = (opts.now ?? new Date()).toISOString();
  return opts.storage.db.transaction((): DecideReviewResult => {
    const record = repo.findById(opts.recordId);
    if (record === null) return { ok: false, reason: 'not_found', record: null };
    if (record.supersededAt !== null) return { ok: false, reason: 'superseded', record };
    if (record.status !== 'pending') return { ok: false, reason: 'already_decided', record };
    if (
      opts.currentProposal !== undefined &&
      proposalHash(opts.currentProposal) !== record.proposalHash
    ) {
      repo.supersede(record.id, at);
      return { ok: false, reason: 'proposal_changed', record: repo.findById(record.id) };
    }
    const decided: ReviewRecord = {
      ...record,
      status: opts.decision,
      decidedBy: opts.decidedBy,
      reason: opts.reason ?? null,
      decidedAt: at,
      signature: null,
      signatureKeyId: null,
    };
    const bytes = reviewDecisionBytes(decided);
    if (opts.signing !== undefined) {
      const { signature, keyInfo } = signEvidenceManifest(
        bytes,
        opts.signing.privateKey,
        opts.signing.keyId,
      );
      decided.signature = signature.toString('base64');
      decided.signatureKeyId = keyInfo.keyId;
    }
    const stored = repo.decide(record.id, {
      status: opts.decision,
      decidedBy: opts.decidedBy,
      reason: decided.reason,
      decidedAt: at,
      signature: decided.signature,
      signatureKeyId: decided.signatureKeyId,
    });
    if (stored === null) return { ok: false, reason: 'already_decided', record };
    opts.auditLogger.append({
      workflowId: record.workflowId,
      phase: 'ORCHESTRATION',
      skillId: null,
      event: 'review.decided',
      payload: {
        recordId: record.id,
        kind: record.kind,
        subjectId: record.subjectId,
        decision: opts.decision,
        proposalHash: record.proposalHash,
        decisionSha256: sha256(bytes),
        decidedBy: opts.decidedBy,
        signed: decided.signature !== null,
      },
      actor: opts.actor,
    });
    return { ok: true, record: stored };
  })();
}

/**
 * Open and decide in one step, for decisions made outside the review queue
 * (`fix --auto`, `test --yes`, `snapshot review --auto-apply`). Idempotent: a
 * record already decided for the same proposal is returned unchanged.
 */
export function recordReviewDecision(opts: {
  storage: Storage;
  auditLogger: AuditLogger;
  workflowId: string;
  kind: ReviewKind;
  subjectId: string;
  summary: string;
  proposal: unknown;
  decision: 'approved' | 'rejected';
  decidedBy: string;
  actor: 'human' | 'system';
  reason?: string | null;
  signing?: ReviewSigning;
  now?: Date;
}): ReviewRecord {
  const record = openReview(opts);
  if (record.status !== 'pending') return record;
  const result = decideReview({
    storage: opts.storage,
    auditLogger: opts.auditLogger,
    recordId: record.id,
    decision: opts.decision,
    decidedBy: opts.decidedBy,
    actor: opts.actor,
    ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
    ...(opts.signing !== undefined ? { signing: opts.signing } : {}),
    ...(opts.now !== undefined ? { now: opts.now } : {}),
  });
  return result.record ?? record;
}

/**
 * Where a subject's review stands for the proposal as it is now. `changed`
 * means the current record was decided (or opened) for a different version.
 */
export function reviewStateFor(opts: {
  storage: Storage;
  kind: ReviewKind;
  subjectId: string;
  currentProposal: unknown;
}): {
  state: 'none' | 'pending' | 'approved' | 'rejected' | 'changed';
  record: ReviewRecord | null;
} {
  const record = new ReviewRecordsRepository(opts.storage.db).currentForSubject(
    opts.kind,
    opts.subjectId,
  );
  if (record === null) return { state: 'none', record: null };
  if (record.proposalHash !== proposalHash(opts.currentProposal)) {
    return { state: 'changed', record };
  }
  return { state: record.status, record };
}

export type ReviewRecordProblem = {
  recordId: string;
  workflowId: string;
  kind: 'record_unaudited' | 'record_modified' | 'signature_invalid' | 'signature_missing';
  detail: string;
};

export type ReviewRecordsVerification = {
  checked: number;
  signed: number;
  problems: ReviewRecordProblem[];
};

/**
 * Verify every decided record: its stored proposal still hashes to the bound
 * version, the decision matches the one in the audit log, and its signature
 * (with a trusted public key) is valid.
 *
 * @param opts.requireSignature Report unsigned decisions (when signing is enabled).
 */
export function verifyReviewRecords(opts: {
  storage: Storage;
  auditLogger: AuditLogger;
  publicKey?: EvidenceSigningKeyInput;
  requireSignature?: boolean;
}): ReviewRecordsVerification {
  const result: ReviewRecordsVerification = { checked: 0, signed: 0, problems: [] };
  const audited = new Map<string, Record<string, unknown>>();
  for (const entry of opts.auditLogger.listEntries({ event: 'review.decided' })) {
    const payload = entry.payload as Record<string, unknown>;
    if (typeof payload['recordId'] === 'string') audited.set(payload['recordId'], payload);
  }
  for (const record of new ReviewRecordsRepository(opts.storage.db).listAll()) {
    if (record.status === 'pending') continue;
    result.checked += 1;
    const problem = (kind: ReviewRecordProblem['kind'], detail: string): void => {
      result.problems.push({ recordId: record.id, workflowId: record.workflowId, kind, detail });
    };
    const bytes = reviewDecisionBytes(record);
    const entry = audited.get(record.id);
    if (entry === undefined) {
      problem('record_unaudited', 'the audit log has no record of this decision');
    } else if (
      entry['decisionSha256'] !== sha256(bytes) ||
      proposalHash(record.proposal) !== record.proposalHash
    ) {
      problem('record_modified', 'the decision or its proposal changed after it was recorded');
    }
    if (record.signature !== null) {
      result.signed += 1;
      if (
        opts.publicKey !== undefined &&
        !verifyEvidenceManifestSignature(
          bytes,
          Buffer.from(record.signature, 'base64'),
          opts.publicKey,
        ).valid
      ) {
        problem('signature_invalid', 'the signature does not match the trusted public key');
      }
    } else if (opts.requireSignature === true) {
      problem('signature_missing', 'evidence signing is enabled but this decision is unsigned');
    }
  }
  return result;
}

/**
 * The latest output a skill recorded for a workflow: what a gate on that skill
 * is reviewing (the same value the orchestrator replays on resume).
 */
export function latestSkillOutput(storage: Storage, workflowId: string, skillId: string): unknown {
  const rows = storage.db
    .prepare(
      `SELECT payload_json FROM audit_log
       WHERE workflow_id = ? AND event = 'artifact.created'
       ORDER BY id`,
    )
    .all(workflowId) as Array<{ payload_json: string }>;
  let output: unknown = null;
  for (const row of rows) {
    const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    if (payload['kind'] === 'skill_output' && payload['skillId'] === skillId) {
      output = payload['output'];
    }
  }
  return output;
}
