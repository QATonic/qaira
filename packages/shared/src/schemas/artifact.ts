import { z } from 'zod';

export const ArtifactType = z.enum([
  'RequirementsManifest',
  'RiskScore',
  'DesignSpec',
  'TestCaseDoc',
  'GeneratedTestFile',
  'SnapshotBaseline',
  'SnapshotDiff',
  'RunResult',
  'ResultClassification',
  'LocatorFix',
  'HealingEvidence',
  'Charter',
  'SessionNote',
  'Defect',
  'ReleaseReadiness',
  'A11yReport',
]);
export type ArtifactType = z.infer<typeof ArtifactType>;

export const Artifact = z.object({
  id: z.string(),
  workflowId: z.string(),
  skillId: z.string(),
  type: ArtifactType,
  path: z.string(),
  contentHash: z.string(),
  confidence: z.number().min(0).max(1),
  createdAt: z.string(),
});
export type Artifact = z.infer<typeof Artifact>;
