import { z } from 'zod';
import { isPortableRelativePath } from '../utils/portable-path.js';

// ── REQUIREMENTS (intake + risk) ─────────────────────────────────

export const Requirement = z.object({
  id: z.string(),
  description: z.string(),
  type: z.enum(['functional', 'non_functional']),
  category: z.enum([
    'auth',
    'data',
    'ui_interaction',
    'navigation',
    'validation',
    'performance',
    'security',
    'accessibility',
    'compatibility',
    'error_handling',
    'integration',
    'other',
  ]),
  priority: z.enum(['P0', 'P1', 'P2', 'P3']),
  acceptanceCriteria: z.array(z.string()).min(1),
  sourceText: z.string(),
});
export type Requirement = z.infer<typeof Requirement>;

export const Ambiguity = z.object({
  id: z.string(),
  type: z.enum([
    'missing_acceptance_criteria',
    'undefined_edge_case',
    'conflicting_requirement',
    'unspecified_error_handling',
    'ambiguous_term',
    'missing_data_constraint',
  ]),
  description: z.string(),
  suggestedClarification: z.string(),
  blocksWorkflow: z.boolean(),
});
export type Ambiguity = z.infer<typeof Ambiguity>;

export const RequirementsIntakeOutput = z.object({
  requirements: z.array(Requirement).min(1),
  ambiguities: z.array(Ambiguity),
  detectedFeatureName: z.string(),
  selfReportedConfidence: z.number().min(0).max(1),
  reasoning: z.string(),
});
export type RequirementsIntakeOutput = z.infer<typeof RequirementsIntakeOutput>;

export const RiskFactor = z.enum([
  'business_critical',
  'user_data_pii',
  'financial_transaction',
  'auth_or_authz',
  'external_integration',
  'complex_state_machine',
  'concurrent_access',
  'high_change_velocity',
  'low_test_coverage_history',
  'regulatory_implication',
  'ux_visible',
  'novel_feature',
]);
export type RiskFactor = z.infer<typeof RiskFactor>;

export const RequirementRisk = z.object({
  requirementId: z.string(),
  level: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']),
  factors: z.array(RiskFactor),
  rationale: z.string(),
});
export type RequirementRisk = z.infer<typeof RequirementRisk>;

export const RiskScoreOutput = z.object({
  perRequirement: z.array(RequirementRisk),
  overallLevel: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']),
  overallRationale: z.string(),
  selfReportedConfidence: z.number().min(0).max(1),
});
export type RiskScoreOutput = z.infer<typeof RiskScoreOutput>;

// ── DESIGN ───────────────────────────────────────────────────────

export const DesignTechnique = z.enum([
  'equivalence_partitioning',
  'boundary_value_analysis',
  'decision_table',
  'state_transition',
  'pairwise_combinatorial',
  'error_guessing',
  'exploratory_charter',
]);
export type DesignTechnique = z.infer<typeof DesignTechnique>;

export const Scenario = z.object({
  id: z.string(),
  name: z.string(),
  requirementIds: z.array(z.string()),
  preconditions: z.array(z.string()),
  steps: z.array(z.string()),
  oracle: z.string(),
  dataNeeds: z.array(z.string()),
  priority: z.enum(['P0', 'P1', 'P2', 'P3']),
  riskLevel: z.enum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL']),
  testType: z.enum([
    'happy_path',
    'negative',
    'boundary',
    'integration',
    'error_handling',
    'state_transition',
  ]),
  automationSuitability: z.number().min(0).max(1),
  designTechnique: DesignTechnique,
  notes: z.string().optional(),
});
export type Scenario = z.infer<typeof Scenario>;

export const CoverageNotes = z.object({
  requirementCoverage: z.array(
    z.object({
      requirementId: z.string(),
      scenarioIds: z.array(z.string()),
    }),
  ),
  gapsIdentified: z.array(z.string()),
  designTechniquesUsed: z.array(DesignTechnique),
});
export type CoverageNotes = z.infer<typeof CoverageNotes>;

export const DesignSpec = z.object({
  featureName: z.string(),
  suiteName: z.string(),
  scenarios: z.array(Scenario).min(1),
  coverageNotes: CoverageNotes,
});
export type DesignSpec = z.infer<typeof DesignSpec>;

export const DesignWebOutput = z.object({
  designSpec: DesignSpec,
  selfReportedConfidence: z.number().min(0).max(1),
  reasoning: z.string(),
});
export type DesignWebOutput = z.infer<typeof DesignWebOutput>;

// design.api uses the same shape; alias for clarity at call sites.
export const DesignApiOutput = DesignWebOutput;
export type DesignApiOutput = z.infer<typeof DesignApiOutput>;

// ── DESIGN VISUAL ────────────────────────────────────────────────

export const VisualSnapshot = z.object({
  id: z.string(),
  name: z.string(),
  route: z.string(),
  state: z.string().optional(),
  setupSteps: z.array(z.string()),
  viewports: z.array(z.string()),
  excludeRegions: z
    .array(
      z.object({
        selector: z.string(),
        reason: z.string(),
      }),
    )
    .default([]),
  priority: z.enum(['P0', 'P1', 'P2', 'P3']),
  notes: z.string().optional(),
});
export type VisualSnapshot = z.infer<typeof VisualSnapshot>;

export const DesignVisualOutput = z.object({
  snapshots: z.array(VisualSnapshot).min(1),
  selfReportedConfidence: z.number().min(0).max(1),
  reasoning: z.string(),
});
export type DesignVisualOutput = z.infer<typeof DesignVisualOutput>;

// ── WRITING ──────────────────────────────────────────────────────

export const GeneratedFile = z.object({
  // Validated here, not only at publication, so an unsafe path fails the
  // writing skill's output check and is retried (defect 3). Containment in
  // the test directory is checked later, where testDir is known.
  path: z.string().refine(isPortableRelativePath, {
    message:
      'path must be a project-relative path using "/" separators, with no "..", ".", empty, absolute, drive-letter, or reserved segments (e.g. "tests/login/login.spec.ts")',
  }),
  contents: z.string(),
  kind: z.enum(['spec', 'page_object', 'fixture', 'helper']),
  scenarioIds: z.array(z.string()).default([]),
});
export type GeneratedFile = z.infer<typeof GeneratedFile>;

export const WriteOutput = z.object({
  files: z.array(GeneratedFile).min(1),
  importsRequired: z.array(z.string()),
  qairaMdSuggestions: z.array(z.string()),
  selfReportedConfidence: z.number().min(0).max(1),
  reasoning: z.string(),
});
export type WriteOutput = z.infer<typeof WriteOutput>;

// ── EXECUTION ────────────────────────────────────────────────────

export const TestResult = z.object({
  file: z.string(),
  name: z.string(),
  status: z.enum(['passed', 'failed', 'flaky', 'skipped', 'blocked']),
  durationMs: z.number().int().nonnegative(),
  error: z
    .object({
      message: z.string(),
      stack: z.string().optional(),
    })
    .optional(),
  attachments: z.array(z.string()).default([]),
});
export type TestResult = z.infer<typeof TestResult>;

export const RunResult = z.object({
  runId: z.string(),
  status: z.enum(['passed', 'failed', 'mixed', 'errored']),
  passedCount: z.number().int().nonnegative(),
  failedCount: z.number().int().nonnegative(),
  flakyCount: z.number().int().nonnegative(),
  skippedCount: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative(),
  perTest: z.array(TestResult),
  artifactsPath: z.string(),
});
export type RunResult = z.infer<typeof RunResult>;

// ── CLASSIFY ─────────────────────────────────────────────────────

export const ResultClassification = z.object({
  category: z.enum([
    'real_failure',
    'flaky',
    'environmental',
    'locator_broken',
    'expectation_outdated',
    // The UI behaved but the BACKEND diverged from its baseline contract — a
    // 4xx/5xx, status change, or response-shape change on a call the test made.
    // Sourced from xray's network diff (v0.4). Routes to create_defect.
    'backend_divergence',
    'unknown',
  ]),
  confidence: z.number().min(0).max(1),
  reasoning: z.string(),
  suggestedAction: z.enum([
    'create_defect',
    'retry',
    'quarantine',
    'heal_locator',
    'update_test',
    'investigate_env',
    'needs_human_review',
  ]),
  signals: z.array(z.string()),
});
export type ResultClassification = z.infer<typeof ResultClassification>;

export const ClassifyResultOutput = z.object({
  classification: ResultClassification,
  selfReportedConfidence: z.number().min(0).max(1),
});
export type ClassifyResultOutput = z.infer<typeof ClassifyResultOutput>;

// ── HEAL ─────────────────────────────────────────────────────────

export const LocatorFix = z.object({
  oldLocator: z.string(),
  newLocator: z.string(),
  fixKind: z.enum([
    'selector_updated',
    'alternative_strategy',
    'wait_added',
    'structure_changed',
    'no_fix_found',
  ]),
  confidence: z.number().min(0).max(1),
  reasoning: z.string(),
  candidatesConsidered: z
    .array(
      z.object({
        locator: z.string(),
        rejected_reason: z.string(),
      }),
    )
    .default([]),
});
export type LocatorFix = z.infer<typeof LocatorFix>;

export const HealLocatorOutput = z.object({
  fix: LocatorFix,
  patchPreview: z.string(),
  applyRecommendation: z.enum(['auto_apply', 'human_review', 'do_not_apply']),
  selfReportedConfidence: z.number().min(0).max(1),
});
export type HealLocatorOutput = z.infer<typeof HealLocatorOutput>;

// ── VISUAL DIFF (skill I/O) ──────────────────────────────────────

export const VisualDiffClassification = z.object({
  verdict: z.enum(['intentional', 'regression', 'noise', 'ambiguous']),
  confidence: z.number().min(0).max(1),
  reasoning: z.string(),
  affectedAreas: z.array(z.string()),
  suggestedAction: z.enum([
    'auto_update_baseline',
    'human_review',
    'file_defect',
    'ignore_as_noise',
  ]),
});
export type VisualDiffClassification = z.infer<typeof VisualDiffClassification>;

export const VisualDiffOutput = z.object({
  classification: VisualDiffClassification,
  selfReportedConfidence: z.number().min(0).max(1),
});
export type VisualDiffOutput = z.infer<typeof VisualDiffOutput>;

// ── VISUAL BASELINES & DIFFS (storage rows) ──────────────────────

export const VisualBaseline = z.object({
  id: z.string(),
  snapshotId: z.string(),
  name: z.string(),
  route: z.string(),
  state: z.string().nullable(),
  viewport: z.string(),
  imagePath: z.string(),
  approvedAt: z.string(),
  approvedBy: z.string().nullable(),
  workflowId: z.string(),
});
export type VisualBaseline = z.infer<typeof VisualBaseline>;

export const VisualDiffStatus = z.enum(['pending', 'approved', 'rejected', 'auto_resolved']);
export type VisualDiffStatus = z.infer<typeof VisualDiffStatus>;

export const VisualDiff = z.object({
  id: z.string(),
  workflowId: z.string(),
  baselineId: z.string(),
  currentImagePath: z.string(),
  diffImagePath: z.string(),
  pixelsChanged: z.number().int().nonnegative(),
  percentageChanged: z.number().min(0).max(100),
  classification: VisualDiffClassification.nullable(),
  status: VisualDiffStatus,
  createdAt: z.string(),
  resolvedAt: z.string().nullable(),
});
export type VisualDiff = z.infer<typeof VisualDiff>;

// ── EXPLORE ──────────────────────────────────────────────────────

export const Charter = z.object({
  mission: z.string(),
  areasToProbe: z.array(z.string()),
  oraclesToWatch: z.array(z.string()),
  techniques: z.array(
    z.enum([
      'input_attack',
      'boundary_probe',
      'navigation_jumble',
      'double_click_chaos',
      'back_button_torture',
      'rapid_fire_actions',
      'stale_state',
      'concurrent_tabs',
    ]),
  ),
  outOfScope: z.array(z.string()),
});
export type Charter = z.infer<typeof Charter>;

export const SessionNote = z.object({
  // Optional because explore.charter runs no browser session: a timestamp
  // could only be invented by the model. Set by the runtime once notes come
  // from executed steps.
  timestamp: z.string().optional(),
  area: z.string(),
  observation: z.string(),
  isFinding: z.boolean(),
  findingSeverity: z.enum(['low', 'medium', 'high', 'critical']).optional(),
  reproSteps: z.array(z.string()).optional(),
  screenshotPath: z.string().optional(),
});
export type SessionNote = z.infer<typeof SessionNote>;

export const Finding = z.object({
  id: z.string(),
  title: z.string(),
  severity: z.enum(['low', 'medium', 'high', 'critical']),
  description: z.string(),
  reproSteps: z.array(z.string()),
  expectedBehavior: z.string(),
  actualBehavior: z.string(),
  attachments: z.array(z.string()).default([]),
});
export type Finding = z.infer<typeof Finding>;

// No durationActual: elapsed time is measured by the runtime, never reported by
// the model (it runs no session, so any duration it gave would be invented).
export const ExploreCharterOutput = z.object({
  charter: Charter,
  sessionNotes: z.array(SessionNote),
  findings: z.array(Finding),
  selfReportedConfidence: z.number().min(0).max(1),
});
export type ExploreCharterOutput = z.infer<typeof ExploreCharterOutput>;

// ── DEFECT ───────────────────────────────────────────────────────

export const DefectCreateOutput = z.object({
  defect: z.object({
    title: z.string(),
    body: z.string(),
    labels: z.array(z.string()),
    severity: z.enum(['low', 'medium', 'high', 'critical']),
  }),
  filed: z.object({
    target: z.enum(['github', 'jira', 'stdout']),
    url: z.string().optional(),
    id: z.string().optional(),
    success: z.boolean(),
    error: z.string().optional(),
  }),
  selfReportedConfidence: z.number().min(0).max(1),
});
export type DefectCreateOutput = z.infer<typeof DefectCreateOutput>;

// ── ACCESSIBILITY AUDIT (audit.a11y) ─────────────────────────────────
//
// axe-core finds the violations deterministically; this skill TRIAGES
// them — prioritizing by real user impact, mapping to a WCAG success
// criterion, and writing a plain-English remediation. The skill must
// NOT invent violations; one triaged issue per axe violation it's given.

export const A11yTriagedIssue = z.object({
  /**
   * Which axe bucket the finding came from:
   *   violation     — undeniable WCAG defect (gates the build).
   *   incomplete    — needs manual review (does NOT gate).
   *   best_practice — recommendation, not a WCAG break (does NOT gate).
   */
  kind: z.enum(['violation', 'incomplete', 'best_practice']),
  /** The axe rule id (e.g. "color-contrast", "label"). */
  ruleId: z.string(),
  /** axe's own impact rating, passed through for traceability. */
  axeImpact: z.enum(['critical', 'serious', 'moderate', 'minor', 'unknown']),
  /** The triaged, user-impact priority (drives defect severity). */
  priority: z.enum(['low', 'medium', 'high', 'critical']),
  /** WCAG success criterion, e.g. "1.4.3" or "4.1.2". Optional. */
  wcagCriterion: z.string().optional(),
  /** Short human-readable title of the issue. */
  title: z.string(),
  /** CSS selectors of affected elements (from axe nodes). */
  affectedSelectors: z.array(z.string()).default([]),
  /** One- or two-line plain-English fix. */
  remediation: z.string(),
});
export type A11yTriagedIssue = z.infer<typeof A11yTriagedIssue>;

export const A11yAuditOutput = z.object({
  issues: z.array(A11yTriagedIssue),
  summary: z.object({
    total: z.number().int().nonnegative(),
    // Priority breakdown (across ALL issues, every kind).
    critical: z.number().int().nonnegative(),
    high: z.number().int().nonnegative(),
    medium: z.number().int().nonnegative(),
    low: z.number().int().nonnegative(),
    // Bucket breakdown — only `violations` gate the build.
    violations: z.number().int().nonnegative(),
    incomplete: z.number().int().nonnegative(),
    bestPractice: z.number().int().nonnegative(),
  }),
  selfReportedConfidence: z.number().min(0).max(1),
  reasoning: z.string(),
});
export type A11yAuditOutput = z.infer<typeof A11yAuditOutput>;
