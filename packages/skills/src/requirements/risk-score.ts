import { z } from 'zod';
import {
  Requirement,
  RiskScoreOutput as RiskScoreOutputSchema,
  type RiskScoreOutput,
} from '@qaira/shared';
import type { Skill } from '@qaira/runtime';

/**
 * Input schema for the `risk.score` skill, verbatim from
 * QAIRA_SkillPromptLibrary.md §2.
 *
 *   requirements:    output of requirements.intake (array of Requirement)
 *   projectContext:  hints sourced from QAIRA.md
 *     - riskHotspots:        bulleted list under "## Risk Hotspots"
 *     - domainSensitivity:   low / medium / high / regulated
 *
 * `domainSensitivity` defaults to "medium" so a missing project memory
 * doesn't block the workflow — the skill falls back to a neutral prior.
 */
export const RiskScoreInput = z.object({
  requirements: z.array(Requirement),
  projectContext: z.object({
    riskHotspots: z.array(z.string()).default([]),
    domainSensitivity: z.enum(['low', 'medium', 'high', 'regulated']).default('medium'),
  }),
});
export type RiskScoreInput = z.infer<typeof RiskScoreInput>;

function buildSystemPrompt(riskHotspots: readonly string[], domainSensitivity: string): string {
  // Verbatim from QAIRA_SkillPromptLibrary.md §2 with `{risk_hotspots}` and
  // `{domain_sensitivity}` substituted.
  const hotspotsRendered = riskHotspots.length === 0 ? '(none specified)' : riskHotspots.join(', ');
  return `You are a senior QA risk assessor. You assign risk levels and factors to requirements
to drive how much testing rigor and review is needed.

Risk levels:
- LOW: simple read-only views, cosmetic changes, isolated UI tweaks. Failure has limited
  blast radius and easy recovery.
- MEDIUM: standard CRUD on non-sensitive data, well-understood flows. Failure is
  noticeable but recoverable.
- HIGH: sensitive data, complex state, integrations with downstream systems, anything
  user-visible that affects trust (auth, payment, content). Failure is costly.
- CRITICAL: financial transactions, auth/authz core, regulatory features, anything
  where failure has irreversible consequences (data loss, security breach,
  compliance violation).

When assigning factors, pick all that apply. The combination of factors should justify
the level you assign.

Rules:
- Auth/authz requirements are at minimum HIGH.
- Financial transaction requirements are CRITICAL.
- "Novel feature" alone is not enough to escalate; pair with other factors.
- The overall workflow level is the maximum of per-requirement levels, but you can
  escalate one level if multiple HIGH requirements interact (compounding risk).

Project context:
- Risk hotspots called out in QAIRA.md: ${hotspotsRendered}
- Domain sensitivity: ${domainSensitivity}

Output via the \`submit\` tool, matching the provided schema exactly.`;
}

function buildUserPrompt(requirements: RiskScoreInput['requirements']): string {
  const requirementsJson = JSON.stringify(requirements, null, 2);
  return `Requirements:
${requirementsJson}

Assign risk to each requirement and an overall workflow risk.`;
}

/**
 * The `risk.score` skill — verbatim from QAIRA_SkillPromptLibrary.md §2,
 * with the A5 confidence-function signature (output, ctx) per
 * Architecture §6.1.
 *
 * Confidence function (from the doc, faithfully reproduced):
 *   reported       = output.selfReportedConfidence
 *   coverage       = |expected ∩ actual| / |expected|     (1 if expected = ∅)
 *   factorCoverage = every per-req risk has ≥1 factor ? 1 : 0.7
 *   confidence     = clamp01(reported * coverage * factorCoverage)
 */
export const riskScoreSkill: Skill<RiskScoreInput, RiskScoreOutput> = {
  id: 'risk.score',
  phase: 'REQUIREMENTS',
  description: 'Assign a risk level and factors to each requirement plus an overall workflow risk.',
  modelTier: 2,
  inputSchema: RiskScoreInput,
  outputSchema: RiskScoreOutputSchema,
  allowedTools: [],
  systemPrompt: (_ctx, input) =>
    buildSystemPrompt(input.projectContext.riskHotspots, input.projectContext.domainSensitivity),
  userPrompt: (_ctx, input) => buildUserPrompt(input.requirements),
  confidenceFn: (output, ctx) => {
    const reported = output.selfReportedConfidence;
    const expectedIds = new Set(ctx.input.requirements.map((r) => r.id));
    const actualIds = new Set(output.perRequirement.map((r) => r.requirementId));
    const coverage =
      expectedIds.size === 0
        ? 1
        : [...expectedIds].filter((id) => actualIds.has(id)).length / expectedIds.size;
    const factorCoverage = output.perRequirement.every((r) => r.factors.length > 0) ? 1 : 0.7;
    return Math.max(0, Math.min(1, reported * coverage * factorCoverage));
  },
};
