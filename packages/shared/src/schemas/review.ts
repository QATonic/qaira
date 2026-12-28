import { z } from 'zod';

/** What a review record is about: a workflow gate, a queued locator heal, or a visual diff. */
export const ReviewKind = z.enum(['gate', 'heal', 'visual']);
export type ReviewKind = z.infer<typeof ReviewKind>;

export const ReviewStatus = z.enum(['pending', 'approved', 'rejected']);
export type ReviewStatus = z.infer<typeof ReviewStatus>;

/**
 * One unified review record (v0.6). The decision is bound to `proposalHash`,
 * the SHA-256 of the canonical proposal the reviewer saw; `supersededAt` is set
 * when the proposal changed afterwards, so an approval no longer applies.
 * See QAIRA_DataSchemas.md "Review records".
 */
export const ReviewRecord = z.object({
  id: z.string(),
  workflowId: z.string(),
  kind: ReviewKind,
  /** gates.id for a gate, the fix workflow id for a heal, visual_diffs.id for a visual diff. */
  subjectId: z.string(),
  summary: z.string(),
  // Optional: JSON drops an undefined value, and a stored record must still load.
  proposal: z.unknown().optional(),
  proposalHash: z.string().regex(/^[0-9a-f]{64}$/u),
  status: ReviewStatus,
  decidedBy: z.string().nullable(),
  reason: z.string().nullable(),
  decidedAt: z.string().nullable(),
  /** Base64 Ed25519 signature over the canonical decision, when evidence signing is on. */
  signature: z.string().nullable(),
  signatureKeyId: z.string().nullable(),
  supersededAt: z.string().nullable(),
  createdAt: z.string(),
});
export type ReviewRecord = z.infer<typeof ReviewRecord>;
