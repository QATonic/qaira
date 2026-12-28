import { z } from 'zod';
import { Sha256Hex } from './evidence.js';
import { LocatorFix } from './skill-io.js';

export const HEALING_EVIDENCE_SCHEMA_VERSION = '1.0.0' as const;

export const HealingEvidenceVerdict = z.enum([
  'pending_reverification',
  'verified',
  'verification_failed_rolled_back',
  'verification_failed_patch_retained',
  'applied_unverified',
]);
export type HealingEvidenceVerdict = z.infer<typeof HealingEvidenceVerdict>;

export const HealingEvidenceRerun = z.object({
  runId: z.string().min(1),
  status: z.enum(['passed', 'failed', 'flaky', 'mixed', 'errored']),
  passedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  flakyCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
});
export type HealingEvidenceRerun = z.infer<typeof HealingEvidenceRerun>;

export const HealingEvidenceManifest = z
  .object({
    schemaVersion: z.literal(HEALING_EVIDENCE_SCHEMA_VERSION),
    kind: z.literal('qaira.healing-evidence'),
    evidenceId: z.string().min(1),
    workflowId: z.string().min(1),
    createdAt: z.string().datetime({ offset: true }),
    supersedesEvidenceId: z.string().min(1).nullable(),
    testFile: z.string().min(1),
    // Exact reported name of the healed test; re-verification judges the heal
    // on this test's result alone (defect 13). Optional: older evidence lacks it.
    testName: z.string().min(1).optional(),
    proposal: LocatorFix,
    domEvidence: z.object({
      url: z.string(),
      htmlSha256: Sha256Hex,
      htmlSizeBytes: z.number().int().nonnegative(),
      accessibilityTreeSha256: Sha256Hex.nullable(),
    }),
    patch: z.object({
      format: z.literal('locator-replacement-v1'),
      beforeSha256: Sha256Hex,
      afterSha256: Sha256Hex,
      forward: z.object({ from: z.string(), to: z.string() }),
      reverse: z.object({ from: z.string(), to: z.string() }),
    }),
    semanticChecks: z
      .array(
        z.object({
          id: z.string().min(1),
          status: z.enum(['passed', 'failed']),
          detail: z.string(),
          diagnosticCodes: z.array(z.string()).default([]),
        }),
      )
      .min(2),
    reruns: z.array(HealingEvidenceRerun),
    verdict: HealingEvidenceVerdict,
    rollback: z.object({
      performed: z.boolean(),
      restoredFileSha256: Sha256Hex.nullable(),
    }),
  })
  .superRefine((manifest, ctx) => {
    const inconsistentPatch =
      manifest.patch.forward.from !== manifest.proposal.oldLocator ||
      manifest.patch.forward.to !== manifest.proposal.newLocator ||
      manifest.patch.reverse.from !== manifest.patch.forward.to ||
      manifest.patch.reverse.to !== manifest.patch.forward.from;
    if (inconsistentPatch) {
      ctx.addIssue({
        code: 'custom',
        path: ['patch'],
        message: 'forward and reverse patches must match the healing proposal',
      });
    }
    if (manifest.rollback.performed !== (manifest.rollback.restoredFileSha256 !== null)) {
      ctx.addIssue({
        code: 'custom',
        path: ['rollback'],
        message: 'rollback digest must be present if and only if rollback was performed',
      });
    }
    if (manifest.verdict === 'pending_reverification') {
      if (
        manifest.supersedesEvidenceId !== null ||
        manifest.reruns.length !== 0 ||
        manifest.rollback.performed
      ) {
        ctx.addIssue({
          code: 'custom',
          path: ['verdict'],
          message: 'pending evidence cannot supersede, include reruns, or report rollback',
        });
      }
      return;
    }
    if (manifest.verdict === 'applied_unverified') {
      if (manifest.reruns.length !== 0 || manifest.rollback.performed) {
        ctx.addIssue({
          code: 'custom',
          path: ['verdict'],
          message: 'unverified evidence cannot include reruns or rollback',
        });
      }
      return;
    }
    if (manifest.supersedesEvidenceId === null || manifest.reruns.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['verdict'],
        message: 'a final verification verdict must supersede pending evidence and include a rerun',
      });
    }
    if (manifest.verdict === 'verification_failed_rolled_back' && !manifest.rollback.performed) {
      ctx.addIssue({
        code: 'custom',
        path: ['rollback'],
        message: 'rolled-back verdict requires rollback evidence',
      });
    }
    if (manifest.verdict !== 'verification_failed_rolled_back' && manifest.rollback.performed) {
      ctx.addIssue({
        code: 'custom',
        path: ['rollback'],
        message: 'only a rolled-back verdict may report a performed rollback',
      });
    }
  });
export type HealingEvidenceManifest = z.infer<typeof HealingEvidenceManifest>;
