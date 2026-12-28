import { describe, expect, it } from 'vitest';
import {
  HEALING_EVIDENCE_SCHEMA_VERSION,
  HealingEvidenceManifest,
} from '../../../src/schemas/healing-evidence.js';

const valid = {
  schemaVersion: HEALING_EVIDENCE_SCHEMA_VERSION,
  kind: 'qaira.healing-evidence',
  evidenceId: '01EVIDENCE',
  workflowId: '01WORKFLOW',
  createdAt: '2026-09-04T12:00:00.000Z',
  supersedesEvidenceId: null,
  testFile: 'tests/login.spec.ts',
  proposal: {
    oldLocator: "page.getByTestId('login')",
    newLocator: "page.getByRole('button', { name: 'Sign in' })",
    fixKind: 'selector_updated',
    confidence: 0.94,
    reasoning: 'The accessible role is stable.',
    candidatesConsidered: [],
  },
  domEvidence: {
    url: 'https://example.test/login',
    htmlSha256: 'a'.repeat(64),
    htmlSizeBytes: 42,
    accessibilityTreeSha256: null,
  },
  patch: {
    format: 'locator-replacement-v1',
    beforeSha256: 'b'.repeat(64),
    afterSha256: 'c'.repeat(64),
    forward: {
      from: "page.getByTestId('login')",
      to: "page.getByRole('button', { name: 'Sign in' })",
    },
    reverse: {
      from: "page.getByRole('button', { name: 'Sign in' })",
      to: "page.getByTestId('login')",
    },
  },
  semanticChecks: [
    { id: 'locator-only-ast-v1', status: 'passed', detail: 'root page', diagnosticCodes: [] },
    {
      id: 'playwright-strict-v1-differential-healing',
      status: 'passed',
      detail: 'TypeScript 5.9.3',
      diagnosticCodes: [],
    },
  ],
  reruns: [],
  verdict: 'pending_reverification',
  rollback: { performed: false, restoredFileSha256: null },
} as const;

const rerun = {
  runId: '01RUN',
  status: 'passed' as const,
  passedCount: 1,
  failedCount: 0,
  flakyCount: 0,
  skippedCount: 0,
  durationMs: 10,
};

describe('HealingEvidenceManifest', () => {
  it('accepts a versioned pending evidence record', () => {
    expect(HealingEvidenceManifest.parse(valid)).toEqual(valid);
  });

  it('rejects an unsupported version or malformed digest', () => {
    expect(() => HealingEvidenceManifest.parse({ ...valid, schemaVersion: '2.0.0' })).toThrow();
    expect(() =>
      HealingEvidenceManifest.parse({
        ...valid,
        domEvidence: { ...valid.domEvidence, htmlSha256: 'not-a-digest' },
      }),
    ).toThrow();
  });

  it('requires both semantic guard records', () => {
    expect(() => HealingEvidenceManifest.parse({ ...valid, semanticChecks: [] })).toThrow();
  });

  it('rejects a patch that does not match the proposal', () => {
    expect(() =>
      HealingEvidenceManifest.parse({
        ...valid,
        patch: { ...valid.patch, reverse: { from: 'wrong', to: 'also-wrong' } },
      }),
    ).toThrow(/patches must match/i);
  });

  it('rejects incoherent pending and final verdict state', () => {
    expect(() =>
      HealingEvidenceManifest.parse({
        ...valid,
        reruns: [rerun],
      }),
    ).toThrow(/pending evidence/i);
    expect(() => HealingEvidenceManifest.parse({ ...valid, verdict: 'verified' })).toThrow(
      /final verification verdict/i,
    );
  });

  it('accepts coherent unverified, verified, and rolled-back verdicts', () => {
    expect(
      HealingEvidenceManifest.parse({ ...valid, verdict: 'applied_unverified' }),
    ).toMatchObject({ verdict: 'applied_unverified' });
    expect(
      HealingEvidenceManifest.parse({
        ...valid,
        verdict: 'verified',
        supersedesEvidenceId: '01PENDING',
        reruns: [rerun],
      }),
    ).toMatchObject({ verdict: 'verified' });
    expect(
      HealingEvidenceManifest.parse({
        ...valid,
        verdict: 'verification_failed_rolled_back',
        supersedesEvidenceId: '01PENDING',
        reruns: [{ ...rerun, status: 'failed', passedCount: 0, failedCount: 1 }],
        rollback: { performed: true, restoredFileSha256: 'b'.repeat(64) },
      }),
    ).toMatchObject({ verdict: 'verification_failed_rolled_back' });
  });

  it('rejects contradictory rollback evidence', () => {
    expect(() =>
      HealingEvidenceManifest.parse({
        ...valid,
        rollback: { performed: false, restoredFileSha256: 'b'.repeat(64) },
      }),
    ).toThrow(/if and only if/i);
    expect(() =>
      HealingEvidenceManifest.parse({
        ...valid,
        verdict: 'verification_failed_rolled_back',
        supersedesEvidenceId: '01PENDING',
        reruns: [{ ...rerun, status: 'failed', passedCount: 0, failedCount: 1 }],
      }),
    ).toThrow(/requires rollback evidence/i);
    expect(() =>
      HealingEvidenceManifest.parse({
        ...valid,
        verdict: 'verified',
        supersedesEvidenceId: '01PENDING',
        reruns: [rerun],
        rollback: { performed: true, restoredFileSha256: 'b'.repeat(64) },
      }),
    ).toThrow(/only a rolled-back verdict/i);
  });
});
