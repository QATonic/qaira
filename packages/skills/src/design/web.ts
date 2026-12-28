import { z } from 'zod';
import {
  DesignWebOutput as DesignWebOutputSchema,
  type DesignWebOutput,
  Requirement,
  RiskScoreOutput,
} from '@qaira/shared';
import type { Skill } from '@qaira/runtime';
import {
  fabricatedCoverageCount,
  minimalScenarioIds,
  requirementCoverageFactor,
  restrictDesignSpec,
  withFeatureName,
} from './design-rules.js';

/**
 * Input schema for the `design.web` skill, verbatim from
 * QAIRA_SkillPromptLibrary.md §3.
 *
 *   requirements:    output of requirements.intake (array of Requirement)
 *   riskScore:       output of risk.score (already-validated)
 *   featureName:     the kebab-case feature name detected in intake
 *   appContext:      project-level hints
 *     - baseUrl:             optional; renders as "(unspecified)" when absent
 *     - knownSelectors:      list from QAIRA.md (defaults to [])
 *     - locatorPreference:   ordered preference list (default
 *                            ['data-testid', 'role', 'text'])
 */
/**
 * F4: design scope. Constrains how broadly the design.web skill
 * extrapolates from a feature description:
 *
 *   - 'minimal':    1 happy_path + 1 negative per requirement. ~3
 *                   scenarios. Fastest, cheapest. For quick smoke
 *                   tests.
 *   - 'standard':   the original behavior — happy + negative +
 *                   boundary + error_handling as applicable.
 *                   ~6-10 scenarios. The default.
 *   - 'exhaustive': all formal techniques (BVA, decision tables,
 *                   pairwise, state transitions, error guessing).
 *                   ~15-25 scenarios. For high-stakes flows where
 *                   the LLM cost is worth the coverage.
 *
 * Default is 'standard' to preserve W3-T3 golden-test stability.
 */
export const DesignScope = z.enum(['minimal', 'standard', 'exhaustive']);
export type DesignScope = z.infer<typeof DesignScope>;

export const DesignWebInput = z.object({
  requirements: z.array(Requirement),
  riskScore: RiskScoreOutput,
  featureName: z.string(),
  appContext: z.object({
    baseUrl: z.string().optional(),
    knownSelectors: z.array(z.string()).default([]),
    locatorPreference: z.array(z.string()).default(['data-testid', 'role', 'text']),
  }),
  scope: DesignScope.default('standard'),
});
export type DesignWebInput = z.infer<typeof DesignWebInput>;

/**
 * A negative scenario on the unauthorized path — API-style access denial or
 * web-login-style credential rejection (the web equivalent).
 */
function isUnauthorizedScenario(s: DesignWebOutput['designSpec']['scenarios'][number]): boolean {
  return (
    s.testType === 'negative' &&
    /\b(401|403|unauthor|forbidden|not (logged|signed) in|without (a )?(token|session|login)|invalid (token|credential|session|password|login)|incorrect (password|credential)|wrong (password|credential)|rejected|denied|bad credential)\b/i.test(
      `${s.name} ${s.oracle} ${s.steps.join(' ')}`,
    )
  );
}

/** The prompt's coverage rules. Minimal scope has its own: the standard rules' mandatory
 *  boundary / error-handling / unauthorized scenarios overrode the minimal footer
 *  (live test: --scope minimal produced 7–22 scenarios). */
function coverageRules(scope: DesignScope): string {
  if (scope === 'minimal') {
    return `Required scenario coverage (MINIMAL scope — keep the suite small):
- One happy_path scenario per requirement; one scenario may cover several requirements
- Exactly one negative scenario for the whole feature (for auth, the invalid-credential or unauthorized path)
- No boundary, error_handling, pairwise, state-transition or exploratory scenarios`;
  }
  return `Required scenario coverage:
- At least one happy_path scenario per requirement
- At least one negative scenario where input is invalid or unexpected
- At least one boundary scenario for any requirement involving size, length, count, or range
- At least one error_handling scenario for any requirement involving network, persistence, or external systems
- For auth/authz: include at least one unauthorized-access scenario`;
}

function buildSystemPrompt(
  projectMemory: string,
  locatorPreference: readonly string[],
  scope: DesignScope,
): string {
  // Verbatim from QAIRA_SkillPromptLibrary.md §3 with `{project_memory}` and
  // `{locator_preference}` substituted.
  return `You are a senior QA engineer. Your job is to DESIGN tests, not to write test code.
You produce a DesignSpec describing what to test, why, and with what oracle. Code
generation happens in a separate skill; do not include any code here.

Use formal test design techniques explicitly. For each scenario, identify which
technique produced it:
- equivalence_partitioning: divide inputs into equivalence classes, test one per class
- boundary_value_analysis: test at the edges of valid/invalid ranges
- decision_table: enumerate combinations of conditions and expected outcomes
- state_transition: test paths through a state machine
- pairwise_combinatorial: cover all pairs of parameter values
- error_guessing: test based on common failure patterns
- exploratory_charter: time-boxed exploration (used sparingly here)

${coverageRules(scope)}

Rules:
- Steps describe user-observable actions, NOT implementation. GOOD: "User clicks Submit". BAD: "POST /api/signup".
- Oracles are observable outcomes. GOOD: "User sees a success toast". BAD: "session.user is set".
- Every oracle must be checkable from what you were given: the feature description, the
  requirements, or the captured pages. Do not invent specifics none of them state (an exact
  URL, wording, element or value): name the outcome at the level the source supports, e.g.
  "the dashboard opens" rather than "the URL is /dashboard" when no source gives the path.
- dataNeeds are categories: "valid email", "password meeting policy", "expired token". NOT concrete values like "test@test.com".
- Tag automationSuitability based on stability (0-1). UI-heavy or visual flows are lower (~0.5-0.7); deterministic flows higher (~0.9).
- coverageNotes.requirementCoverage MUST cover every requirement. If a requirement has no scenario, list it in \`gapsIdentified\`.

Project context:
${projectMemory}

Locator preference (informational; writers will use this):
${locatorPreference.join(', ')}

Output via the \`submit\` tool, matching the provided schema exactly.`;
}

function buildUserPrompt(input: DesignWebInput): string {
  const requirementsJson = JSON.stringify(input.requirements, null, 2);
  const riskScoreJson = JSON.stringify(input.riskScore, null, 2);
  const baseUrl = input.appContext.baseUrl ?? '(unspecified)';
  const knownSelectors =
    input.appContext.knownSelectors.length === 0
      ? '(none)'
      : input.appContext.knownSelectors.join(', ');
  return `Feature: ${input.featureName}

Requirements:
${requirementsJson}

Risk assessment:
${riskScoreJson}

App context:
- Base URL: ${baseUrl}
- Known selectors: ${knownSelectors}

${scopeFooter(input.scope)}`;
}

/**
 * F4: scope-aware closing instruction. The minimal/exhaustive
 * variants override the "comprehensive" default with explicit
 * scenario-count guidance — the model is sensitive to count
 * targets even more than to technique vocabulary, so this is
 * where the LLM-cost knob actually lives.
 */
function scopeFooter(scope: DesignScope): string {
  switch (scope) {
    case 'minimal':
      return [
        'Generate a MINIMAL DesignSpec — 1 happy_path + 1 negative scenario per requirement.',
        'Aim for ≤ 3 scenarios total for a single-requirement feature.',
        'Skip pairwise, decision tables, state transitions, and exploratory charters.',
        'Use equivalence_partitioning as the dominant technique.',
      ].join('\n');
    case 'exhaustive':
      return [
        'Generate an EXHAUSTIVE DesignSpec — apply every applicable formal',
        'technique: boundary_value_analysis, decision_table, state_transition,',
        'pairwise_combinatorial, error_guessing, and exploratory_charter where',
        'the requirement warrants it. ≥ 5 scenarios per requirement is normal.',
      ].join('\n');
    case 'standard':
    default:
      return 'Generate a comprehensive DesignSpec for web UI testing.';
  }
}

/**
 * The `design.web` skill — verbatim from QAIRA_SkillPromptLibrary.md §3,
 * with the A5 confidence-function signature (output, ctx) per
 * Architecture §6.1.
 *
 * Confidence function (multiplicative form, faithfully reproduced from
 * the §3 inline snippet — the shared "DesignSpec coverage rules" table
 * at the top of the doc gives the same penalties in subtractive form;
 * we follow the inline §3 implementation here. design.api will reuse
 * this logic via the shared DESIGN_SPEC_RULES constant when it lands):
 *
 *   reported           = output.selfReportedConfidence
 *   reqCoverage        = |covered ∩ expected| / |expected|        (R-COV)
 *   negativePresence   = (>1 reqs && no negative)  ? 0.8 : 1       (R-NEG)
 *   sufficiency        = scenarios.length >= 3      ? 1   : 0.7    (R-COUNT)
 *   techniqueDiversity = techniquesUsed.length >= 2 ? 1   : 0.85   (R-DIV)
 *   confidence         = clamp01(reported * the four factors above)
 */
export const designWebSkill: Skill<DesignWebInput, DesignWebOutput> = {
  id: 'design.web',
  phase: 'DESIGN',
  description:
    'Generate a DesignSpec for a web UI feature using formal test design techniques (no code).',
  modelTier: 2,
  inputSchema: DesignWebInput,
  outputSchema: DesignWebOutputSchema,
  allowedTools: [],
  systemPrompt: (ctx, input) =>
    buildSystemPrompt(ctx.projectMemory, input.appContext.locatorPreference, input.scope),
  // The requested feature name is kept, and minimal scope is enforced, not
  // just requested: trim to happy paths covering every requirement plus one
  // negative (preferring an unauthorized path).
  normalizeOutput: (output, input) => {
    const named = withFeatureName(output.designSpec, input.featureName);
    const designSpec =
      input.scope !== 'minimal'
        ? named
        : restrictDesignSpec(
            named,
            minimalScenarioIds(
              named.scenarios,
              input.requirements.map((r) => r.id),
              { preferNegative: isUnauthorizedScenario },
            ),
          );
    return designSpec === output.designSpec ? output : { ...output, designSpec };
  },
  userPrompt: (_ctx, input) => buildUserPrompt(input),
  confidenceFn: (output, ctx) => {
    const { input } = ctx;
    const reported = output.selfReportedConfidence;

    // R-COV — every requirement must be covered by ≥1 scenario that
    // ACTUALLY EXISTS in designSpec.scenarios (shared rule, so design.api
    // can't diverge). A requirement whose coverage map points at
    // non-existent scenario ids does NOT count as covered.
    const reqIds = input.requirements.map((r) => r.id);
    const reqCoverage = requirementCoverageFactor(output.designSpec, reqIds);

    // Penalise a coverage map that references scenario ids that don't
    // exist (fabricated coverage) — separate from raw R-COV so a partially
    // hallucinated map is caught even if other requirements are covered.
    const fabricated = fabricatedCoverageCount(output.designSpec);
    const coverageHonesty = fabricated === 0 ? 1 : 0.7;

    // R-NEG — for non-trivial workflows (>1 requirement) at least one
    // scenario must be negative.
    const hasNegative = output.designSpec.scenarios.some((s) => s.testType === 'negative');
    const negativePresence = input.requirements.length > 1 && !hasNegative ? 0.8 : 1;

    // R-COUNT — sufficient scenario count (≥ 3 for any non-trivial
    // workflow). Trivially small specs are penalised regardless.
    // A minimal-scope spec is small by design: two scenarios suffice.
    const sufficiency =
      output.designSpec.scenarios.length >= (input.scope === 'minimal' ? 2 : 3) ? 1 : 0.7;

    // R-DIV — at least two distinct design techniques used (single-
    // technique specs miss the depth signal).
    // Minimal scope asks for equivalence partitioning only.
    const techniqueDiversity =
      input.scope === 'minimal' || output.designSpec.coverageNotes.designTechniquesUsed.length >= 2
        ? 1
        : 0.85;

    // R-AUTH — the prompt (and CLAUDE.md oracle) mandates an
    // unauthorized-access scenario for auth/authz features. When the
    // requirements mention auth, require ≥1 negative scenario whose text
    // signals an unauthorized/forbidden path. Only applies when relevant.
    const mentionsAuth = input.requirements.some((r) =>
      /\b(auth|authz|authoriz|login|log in|sign in|permission|access control|role|token|session)\b/i.test(
        `${r.description} ${r.id}`,
      ),
    );
    const hasUnauthorizedScenario = output.designSpec.scenarios.some(isUnauthorizedScenario);
    const authScenario = !mentionsAuth || hasUnauthorizedScenario ? 1 : 0.75;

    return Math.max(
      0,
      Math.min(
        1,
        reported *
          reqCoverage *
          coverageHonesty *
          negativePresence *
          sufficiency *
          techniqueDiversity *
          authScenario,
      ),
    );
  },
};
