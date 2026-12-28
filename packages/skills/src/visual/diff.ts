import { z } from 'zod';
import { VisualDiffOutput as VisualDiffOutputSchema, type VisualDiffOutput } from '@qaira/shared';
import { prepareDiffVisionImages, type Skill } from '@qaira/runtime';
import { withUntrustedRule } from '../untrusted.js';

/**
 * Input schema for the `visual.diff` skill, verbatim from
 * QAIRA_SkillPromptLibrary.md §11.
 *
 *   snapshotName / route / state — identifying metadata
 *   baselineImage / currentImage / diffImage — PNG file paths. The
 *     skill's `images` hook loads them and the runner sends them as
 *     image content blocks (defect 12): baseline + current cropped to
 *     the changed area, plus the full-page diff, all size-bounded.
 *     The paths themselves never go into the prompt.
 *   diffStats — output of W6-T3's diffImages() (changedRegions are
 *     already x/y/width/height bboxes; v0.1 mapping happens in the
 *     CLI when it calls this skill).
 *   recentChanges — optional repo context to disambiguate
 *     intentional vs regression
 */
export const VisualDiffInput = z.object({
  snapshotName: z.string(),
  route: z.string(),
  state: z.string().optional(),
  baselineImage: z.string(),
  currentImage: z.string(),
  diffImage: z.string(),
  diffStats: z.object({
    pixelsChanged: z.number(),
    totalPixels: z.number(),
    percentageChanged: z.number(),
    changedRegions: z.array(
      z.object({
        x: z.number(),
        y: z.number(),
        width: z.number(),
        height: z.number(),
      }),
    ),
  }),
  recentChanges: z
    .object({
      commitMessages: z.array(z.string()).default([]),
      changedFiles: z.array(z.string()).default([]),
    })
    .optional(),
});
export type VisualDiffInput = z.infer<typeof VisualDiffInput>;

function buildSystemPrompt(projectMemory: string): string {
  // Verbatim from QAIRA_SkillPromptLibrary.md §11 with `{project_memory}`
  // substituted.
  return `You are a senior visual QA engineer. You determine whether a pixel diff between a
baseline screenshot and the current screenshot is intentional or a regression.

Decision criteria:
- intentional: change is consistent with stated intent (recent commit messages match
  changed areas), affects design tokens (colors, spacing, typography) coherently, or
  affects a region that was modified in the recent commits.
- regression: change appears unintentional — element clipped, overlapping text,
  layout broken, missing element, color change inconsistent with rest of UI.
- noise: changes are sub-pixel (e.g., antialiasing differences across runs), affect
  < 0.05% of pixels, no semantic content changed.
- ambiguous: visual change is real and meaningful but you cannot determine intent
  without more context.

Confidence guidance:
- > 0.9: very strong signal one way (e.g., commit message says "redesign header" and
  diff is in header)
- 0.7–0.9: strong heuristic (e.g., changed region matches changed file path)
- < 0.7: classify as ambiguous and request human review

suggestedAction mapping:
- intentional + confidence > 0.85 → auto_update_baseline
- intentional + confidence ≤ 0.85 → human_review
- regression + confidence > 0.7 → file_defect
- regression + confidence ≤ 0.7 → human_review
- noise + confidence > 0.8 → ignore_as_noise
- ambiguous → human_review

Project context:
${projectMemory}

Output via the \`submit\` tool.`;
}

/** Region boxes listed in the prompt; the diff image shows the rest. */
const MAX_REGIONS_IN_PROMPT = 10;

function buildUserPrompt(input: VisualDiffInput): string {
  // QAIRA_SkillPromptLibrary.md §11 user-prompt template. The images
  // arrive as content blocks after this text, each preceded by its
  // "[Image N: …]" label; file paths are not sent (the model can't open
  // them). Pixel stats and region boxes stay in the text.
  const recent = input.recentChanges;
  const commits =
    recent === undefined || recent.commitMessages.length === 0
      ? '(none provided)'
      : recent.commitMessages.map((m) => `- ${m}`).join('\n');
  const changedFiles =
    recent === undefined || recent.changedFiles.length === 0
      ? '(none provided)'
      : recent.changedFiles.map((f) => `- ${f}`).join('\n');
  const stateLine = input.state !== undefined ? `\nState: ${input.state}` : '';
  const regions = input.diffStats.changedRegions;
  const shown = regions
    .slice(0, MAX_REGIONS_IN_PROMPT)
    .map((r) => `- x=${r.x} y=${r.y} w=${r.width} h=${r.height}`)
    .join('\n');
  const more =
    regions.length > MAX_REGIONS_IN_PROMPT
      ? `\n- …and ${regions.length - MAX_REGIONS_IN_PROMPT} more`
      : '';
  return `Snapshot: ${input.snapshotName}
Route: ${input.route}${stateLine}

Pixel diff: ${input.diffStats.percentageChanged.toFixed(4)}% changed across ${regions.length} region(s).
Changed regions (pixels, full-page coordinates):
${shown || '(none)'}${more}

Recent commits:
${commits}

Changed files in recent commits:
${changedFiles}

Three images are attached after this text, each preceded by its label:
[Image 1: baseline] and [Image 2: current] show the same changed area;
[Image 3: diff] shows the whole page: red pixels got lighter (content removed),
green pixels got darker (content added), faded pixels are unchanged.
Base your verdict on what you see in them. If no images are attached, you
cannot see the pixels: classify as ambiguous.

Classify this diff.`;
}

/**
 * The `visual.diff` skill — verbatim from QAIRA_SkillPromptLibrary.md
 * §11, with the A5 confidence-function signature `(output, ctx)` per
 * Architecture §6.1.
 *
 * Confidence function (faithfully reproduced from §11):
 *   reported   = output.selfReportedConfidence
 *   c          = output.classification.confidence
 *   sanity     = (verdict === 'ambiguous' && (reported > 0.6 || c > 0.6)) ? 0.5 : 1
 *   noiseBound = (verdict === 'noise' && percentageChanged >= 0.05) ? 0.3 : 1
 *   confidence = clamp01(reported * c * sanity * noiseBound)
 *
 * The `ambiguous` sanity check is the BuildPlan W6-T4 contract: a
 * model that hedges to "ambiguous" but claims high confidence is
 * incoherent (it's confident it can't tell?). Penalise so the gate
 * engine treats it as low-confidence and routes to human review.
 *
 * The `noiseBound` check enforces the prompt's own definition of noise
 * (sub-pixel, < 0.05% of pixels). A model that labels a LARGER diff
 * "noise" contradicts the rule it was given — collapse its confidence so
 * the gate routes it to human review rather than silently ignoring a real
 * change. This is a deterministic guardrail the model can't talk past.
 *
 * Vision: the `images` hook sends baseline, current and diff as image
 * content blocks for both providers (defect 12). If they can't be
 * loaded, the runner makes a text-only call and `snapshot check` does
 * not trust an "intentional" verdict from it.
 */
export const visualDiffSkill: Skill<VisualDiffInput, VisualDiffOutput> = {
  id: 'visual.diff',
  phase: 'SPECIALIZED',
  description:
    'Classify a baseline-vs-current image diff as intentional / regression / noise / ambiguous.',
  modelTier: 2,
  inputSchema: VisualDiffInput,
  outputSchema: VisualDiffOutputSchema,
  allowedTools: [],
  systemPrompt: (ctx) => withUntrustedRule(buildSystemPrompt(ctx.projectMemory)),
  userPrompt: (_ctx, input) => buildUserPrompt(input),
  images: (_ctx, input) =>
    prepareDiffVisionImages({
      baselinePath: input.baselineImage,
      currentPath: input.currentImage,
      diffPath: input.diffImage,
      changedRegions: input.diffStats.changedRegions,
    }),
  confidenceFn: (output, ctx) => {
    const reported = output.selfReportedConfidence;
    const c = output.classification.confidence;
    const verdict = output.classification.verdict;
    const sanity = verdict === 'ambiguous' && (reported > 0.6 || c > 0.6) ? 0.5 : 1;
    // Enforce the prompt's noise definition (< 0.05% of pixels). A "noise"
    // verdict on a bigger diff is self-contradictory — collapse confidence
    // so the gate routes it to human review. ctx.input is always present
    // in the runner; guard defensively for direct unit calls.
    const pct = ctx?.input?.diffStats?.percentageChanged ?? 0;
    const noiseBound = verdict === 'noise' && pct >= 0.05 ? 0.3 : 1;
    return Math.max(0, Math.min(1, reported * c * sanity * noiseBound));
  },
};
