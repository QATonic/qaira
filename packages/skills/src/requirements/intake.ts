import { z } from 'zod';
import {
  RequirementsIntakeOutput as RequirementsIntakeOutputSchema,
  type RequirementsIntakeOutput,
} from '@qaira/shared';
import type { Skill } from '@qaira/runtime';

/**
 * Input schema for the `requirements.intake` skill, verbatim from
 * QAIRA_SkillPromptLibrary.md §1.
 *
 *   description: free-text user input describing the feature
 *   command:     which CLI command invoked the skill (test/explore/fix)
 *   testType:    web (default), api, or visual
 *   apiSpec:     optional OpenAPI text passed only for testType=api
 */
export const RequirementsIntakeInput = z.object({
  description: z.string().min(3),
  command: z.enum(['test', 'explore', 'fix']),
  testType: z.enum(['web', 'api', 'visual']).default('web'),
  apiSpec: z.string().optional(),
});
export type RequirementsIntakeInput = z.infer<typeof RequirementsIntakeInput>;

/** Per the doc snippet: "{apiSpec_truncated_to_4k}". */
export const API_SPEC_TRUNCATE = 4096;

function buildSystemPrompt(projectMemory: string): string {
  // Verbatim from QAIRA_SkillPromptLibrary.md §1 with `${projectMemory}`
  // substituted for the `{project_memory}` placeholder.
  return `You are a senior QA business analyst. You convert raw feature descriptions into
structured, testable requirements. You do NOT design tests; you only extract and
clarify what needs to be tested.

Your job:
1. Decompose the description into discrete, testable requirements (functional and
   non-functional). Number them R1, R2, ...
2. For each requirement, write at least one acceptance criterion in Given/When/Then
   form, even if the user did not provide one.
3. Detect ambiguities, missing acceptance criteria, undefined edge cases, conflicting
   requirements, unspecified error handling. Flag each with a \`blocksWorkflow\` boolean
   indicating whether this ambiguity is severe enough that we should not proceed to
   design without clarification.
4. Detect a short canonical feature name (kebab-case, ≤ 4 words) for use in file paths
   and audit identifiers.

Constraints:
- Each requirement must be independently testable.
- Do not invent requirements not implied by the input. Extracted, not imagined.
- If the input is too vague to produce any requirement, output a single placeholder
  requirement (description: "feature insufficiently specified") AND at least one
  \`Ambiguity\` with \`blocksWorkflow: true\`. (The doc snippet says "empty array",
  but the output schema enforces \`.min(1)\` on requirements; emit a placeholder so
  validation passes and the gate engine can pause for clarification.)
- Acceptance criteria should be observable, not implementation details.
  GOOD: "Then the user reaches their dashboard"
  BAD:  "Then the JWT is created server-side"
- State only specifics the description (or spec) gives: do not invent exact URLs, page
  names, messages or values. Describe the outcome at the level the source supports, and
  record a missing detail as an Ambiguity instead of guessing it.

Project context (excerpt):
${projectMemory}

Output via the \`submit\` tool, matching the provided schema exactly.`;
}

function buildUserPrompt(input: RequirementsIntakeInput): string {
  const apiSpecBlock =
    input.apiSpec !== undefined && input.apiSpec.length > 0
      ? `\n\nOpenAPI spec excerpt:\n"""\n${input.apiSpec.slice(0, API_SPEC_TRUNCATE)}\n"""`
      : '';
  return `Command: ${input.command}
Test type: ${input.testType}

Description:
"""
${input.description}
"""${apiSpecBlock}

Extract requirements and any ambiguities. Detect a feature name.`;
}

/**
 * The `requirements.intake` skill — verbatim from
 * QAIRA_SkillPromptLibrary.md §1, with the A5 confidence-function
 * signature (output, ctx) per Architecture §6.1.
 *
 * Confidence function (from the doc, faithfully reproduced):
 *   reported              = output.selfReportedConfidence
 *   blockingAmbiguities   = ambiguities filtered by blocksWorkflow=true
 *   ambiguityPenalty      = min(1, 1 - 0.2*N)   // doc snippet
 *   sufficiency           = requirements.length >= 2 ? 1 : 0.7
 *   confidence            = clamp01(reported * ambiguityPenalty * sufficiency)
 */
export const requirementsIntakeSkill: Skill<RequirementsIntakeInput, RequirementsIntakeOutput> = {
  id: 'requirements.intake',
  phase: 'REQUIREMENTS',
  description:
    'Convert a free-text feature description into structured requirements with ambiguity flags.',
  modelTier: 2,
  inputSchema: RequirementsIntakeInput,
  outputSchema: RequirementsIntakeOutputSchema,
  allowedTools: [],
  systemPrompt: (ctx) => buildSystemPrompt(ctx.projectMemory),
  userPrompt: (_ctx, input) => buildUserPrompt(input),
  confidenceFn: (output) => {
    const reported = output.selfReportedConfidence;
    const blockingAmbiguities = output.ambiguities.filter((a) => a.blocksWorkflow).length;
    const ambiguityPenalty = Math.min(1, 1 - blockingAmbiguities * 0.2);
    const sufficiency = output.requirements.length >= 2 ? 1 : 0.7;
    return Math.max(0, Math.min(1, reported * ambiguityPenalty * sufficiency));
  },
};
