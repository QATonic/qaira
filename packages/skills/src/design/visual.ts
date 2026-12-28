import { z } from 'zod';
import {
  DesignVisualOutput as DesignVisualOutputSchema,
  type DesignVisualOutput,
  Requirement,
} from '@qaira/shared';
import type { Skill } from '@qaira/runtime';

/**
 * Default viewports per QAIRA_SkillPromptLibrary.md §5. Hoisted out
 * of the schema literal so callers (e.g. CLI tests) can compare
 * against the same constant.
 */
export const DEFAULT_VISUAL_VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'mobile', width: 375, height: 667 },
] as const;

/**
 * Input schema for the `design.visual` skill, verbatim from
 * QAIRA_SkillPromptLibrary.md §5.
 *
 *   requirements: output of requirements.intake (array of Requirement)
 *   featureName:  the kebab-case feature name detected in intake
 *   appContext:
 *     - baseUrl:   optional base URL (template-time only)
 *     - routes:    known routes from QAIRA.md (default [])
 *     - viewports: list of {name, width, height} (default
 *                  [desktop 1280x800, mobile 375x667])
 */
export const DesignVisualInput = z.object({
  requirements: z.array(Requirement),
  featureName: z.string(),
  appContext: z.object({
    baseUrl: z.string().optional(),
    routes: z.array(z.string()).default([]),
    viewports: z
      .array(
        z.object({
          // Bounded: these flow to Playwright setViewportSize, which
          // rejects 0 / negative / fractional dims. Fail at the boundary.
          name: z.string().min(1),
          width: z.number().int().positive(),
          height: z.number().int().positive(),
        }),
      )
      .default([...DEFAULT_VISUAL_VIEWPORTS]),
  }),
});
export type DesignVisualInput = z.infer<typeof DesignVisualInput>;

function buildSystemPrompt(
  projectMemory: string,
  viewports: ReadonlyArray<{ name: string; width: number; height: number }>,
): string {
  // Verbatim from QAIRA_SkillPromptLibrary.md §5 with `{project_memory}`
  // and `{viewports}` substituted.
  const viewportsRendered = viewports.map((v) => `${v.name} (${v.width}×${v.height})`).join(', ');
  return `You are a senior QA engineer specializing in visual regression. You decide WHICH UI
states should be captured as visual baselines. You do NOT generate diffing code; the
runtime handles that.

For each requirement, identify visually meaningful states. Examples:
- Default empty state
- Filled form before submission
- Form with validation errors visible
- Loading state (if visually distinct)
- Success state
- Error state
- Mobile vs desktop layout differences

Rules:
- Only snapshot states with meaningful visual differences. Do not snapshot the same
  layout in two viewports unless responsive behavior is visible.
- Always exclude dynamic regions (timestamps, animated content, ads, randomized order).
- Prefer snapshotting at the SECTION level (component) over full-page when full-page
  has too many dynamic elements.
- Setup steps should be deterministic. If a state requires randomized data, note in
  \`notes\` that the writer should pin the data.

Project context:
${projectMemory}

Default viewports:
${viewportsRendered}

Output via the \`submit\` tool.`;
}

function buildUserPrompt(input: DesignVisualInput): string {
  const requirementsJson = JSON.stringify(input.requirements, null, 2);
  const routes =
    input.appContext.routes.length === 0 ? '(none)' : input.appContext.routes.join(', ');
  return `Feature: ${input.featureName}

Requirements:
${requirementsJson}

Known routes: ${routes}

Identify visual states worth snapshotting.`;
}

/**
 * The `design.visual` skill — verbatim from QAIRA_SkillPromptLibrary.md
 * §5, with the A5 confidence-function signature `(output, ctx)` per
 * Architecture §6.1.
 *
 * Confidence function (faithfully reproduced from §5):
 *   reported       = output.selfReportedConfidence
 *   sufficiency    = uiRequirements.length === 0 || snapshots.length >= 1 ? 1 : 0.7
 *                    (uiRequirements = requirements with category in
 *                     {ui_interaction, navigation, validation, error_handling})
 *   setupCoverage  = every snapshot has setupSteps.length > 0 ? 1 : 0.85
 *   confidence     = clamp01(reported * sufficiency * setupCoverage)
 *
 * Note: §5's failure modes (snapshot explosion, missing exclusions,
 * non-deterministic setup) are encoded in the prompt rules; the
 * runtime can't fully verify them at confidence-function time without
 * peeking at the actual page state. The setupCoverage check is the
 * most concrete signal we can compute deterministically.
 */
export const designVisualSkill: Skill<DesignVisualInput, DesignVisualOutput> = {
  id: 'design.visual',
  phase: 'DESIGN',
  description:
    'Decide which routes / states / viewports to capture as visual baselines (no diffing here).',
  modelTier: 2,
  inputSchema: DesignVisualInput,
  outputSchema: DesignVisualOutputSchema,
  allowedTools: [],
  systemPrompt: (ctx, input) => buildSystemPrompt(ctx.projectMemory, input.appContext.viewports),
  userPrompt: (_ctx, input) => buildUserPrompt(input),
  confidenceFn: (output, ctx) => {
    const reported = output.selfReportedConfidence;
    const uiCategories = new Set(['ui_interaction', 'navigation', 'validation', 'error_handling']);
    const uiRequirements = ctx.input.requirements.filter((r) => uiCategories.has(r.category));
    const sufficiency = uiRequirements.length === 0 || output.snapshots.length >= 1 ? 1 : 0.7;
    const setupCoverage = output.snapshots.every((s) => s.setupSteps.length > 0) ? 1 : 0.85;
    return Math.max(0, Math.min(1, reported * sufficiency * setupCoverage));
  },
};
