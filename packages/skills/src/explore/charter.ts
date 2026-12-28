import { z } from 'zod';
import {
  ExploreCharterOutput as ExploreCharterOutputSchema,
  type ExploreCharterOutput,
} from '@qaira/shared';
import type { Skill } from '@qaira/runtime';
import { untrusted, withUntrustedRule } from '../untrusted.js';

/**
 * Input schema for the `explore.charter` skill.
 *
 * Scope (per BuildPlan W8-T2 risk note + the "non-autonomous variant"
 * fallback): this is a SINGLE-CALL skill that produces the charter,
 * planned probes, and unverified hypotheses in one round trip. No
 * browser session runs, so the output carries no timings (defect 10).
 * Optional `pageSnapshot` grounds the LLM in the real app state
 * captured by the runtime BEFORE the skill runs (one Playwright DOM
 * pass — same infra heal.locator already uses). A real exploratory
 * browser loop is v0.7 roadmap scope.
 *
 * Fields:
 *   url           — required app URL the explorer focused on
 *   duration      — time budget in seconds (60–3600); default 600
 *   focus         — optional natural-language hint ("checkout flow")
 *   riskHotspots  — bullet list from QAIRA.md driving probe order
 *   knownBugs     — areas to skip (already-known issues)
 *   pageSnapshot  — optional initial DOM/URL grounding from the
 *                   runtime's pre-skill capture step
 */
export const ExploreCharterInput = z.object({
  url: z.string().url(),
  duration: z.number().min(60).max(3600).default(600),
  focus: z.string().optional(),
  riskHotspots: z.array(z.string()).default([]),
  knownBugs: z.array(z.string()).default([]),
  pageSnapshot: z
    .object({
      url: z.string(),
      html: z.string().optional(),
      consoleErrors: z.array(z.string()).default([]),
      title: z.string().optional(),
    })
    .optional(),
});
export type ExploreCharterInput = z.infer<typeof ExploreCharterInput>;

/** HTML budget injected into the prompt — truncated server-side. */
export const EXPLORE_HTML_MAX_CHARS = 20_000;

function buildSystemPrompt(projectMemory: string): string {
  // Adapted from QAIRA_SkillPromptLibrary.md §12 with the v0.1 scope
  // tweak documented inline: this is a single-call skill, NOT a
  // multi-turn agent in v0.1. The doc's three-phase prompt structure
  // is preserved so the v0.5 multi-turn variant can swap in cleanly.
  return `You are a senior exploratory tester. You plan exploratory sessions and form
hypotheses about bugs that scripted tests miss.

IMPORTANT: no browser session is run. The runtime captured one DOM snapshot before
you were called, and that snapshot is all you can see. You produce a charter plus
hypotheses from it and your reasoning about likely failure modes. Nothing you write
has been executed or reproduced, so do not describe actions as performed, do not
invent timings, and do NOT request tool calls.

Phase 1 — Charter:
- Mission: one sentence stating what you'll explore and why.
- Areas to probe: 3-5 specific UI areas / flows.
- Oracles to watch: observable signs of bugs (e.g., "form fields accept whitespace-only
  input", "browser back button breaks state").
- Techniques: select 3-5 from the enum.
- Out of scope: explicitly exclude knownBugs and unrelated areas.

Phase 2 — Planned probes (session notes):
- Produce one SessionNote per area to probe: what you would try and what the snapshot
  suggests. Leave \`timestamp\` unset.
- Mark \`isFinding: true\` for any note where the snapshot or your reasoning surfaces a
  concrete probable bug (NOT a generic concern). Hypotheses without a concrete trigger
  are noise — leave them as observations only.

Phase 3 — Hypotheses (the \`findings\` array):
- Convert each isFinding=true note into a structured Finding. Each one is an
  unverified hypothesis that a human or a later replay must confirm.
- Severity:
  - critical: data loss, security exposure, full-app crash
  - high: feature unusable, blocks user goal
  - medium: workaround exists, degraded UX
  - low: cosmetic, minor inconsistency
- reproSteps: the steps someone should take to check the hypothesis. NEVER include a
  finding without them.
- attachments: leave empty (the runtime attaches the captured snapshot).

Scope: plan for the user's time budget, but do NOT pad notes — sparse, accurate
hypotheses beat dense generic ones.

Hallucination guardrail: every Finding must trace back to either (a) something
visible in pageSnapshot.html / pageSnapshot.consoleErrors, or (b) a documented
risk hotspot or known failure pattern. Generic "the form might have validation
issues" findings are NOT acceptable in v0.1 — drop them or move them to a
non-finding SessionNote with isFinding=false.

Project context:
${projectMemory}

Output via the \`submit\` tool, matching the provided schema exactly.`;
}

function buildUserPrompt(input: ExploreCharterInput): string {
  const focus = input.focus ?? '(unspecified — explore broadly)';
  const riskHotspots = input.riskHotspots.length === 0 ? '(none)' : input.riskHotspots.join('; ');
  const knownBugs = input.knownBugs.length === 0 ? '(none)' : input.knownBugs.join('; ');
  let snapshotBlock = '(no pageSnapshot provided — operate from URL + reasoning alone)';
  if (input.pageSnapshot) {
    const html = input.pageSnapshot.html ?? '';
    const truncated =
      html.length > EXPLORE_HTML_MAX_CHARS
        ? html.slice(0, EXPLORE_HTML_MAX_CHARS) +
          `\n<!-- truncated at ${EXPLORE_HTML_MAX_CHARS} chars -->`
        : html;
    const errors =
      input.pageSnapshot.consoleErrors.length === 0
        ? '(none)'
        : input.pageSnapshot.consoleErrors.map((e) => `- ${e}`).join('\n');
    snapshotBlock = `Captured URL: ${input.pageSnapshot.url}
Page title: ${untrusted('page-title', input.pageSnapshot.title ?? '(unknown)')}
Console errors at capture time:
${untrusted('console-errors', errors)}

HTML (truncated to ${EXPLORE_HTML_MAX_CHARS} chars):
${untrusted('page-html', truncated || '(no HTML captured)')}`;
  }
  return `URL to explore: ${input.url}
Time budget: ${input.duration} seconds
Focus: ${focus}
Risk hotspots: ${riskHotspots}
Known bugs (skip): ${knownBugs}

Page snapshot:
${snapshotBlock}

Generate the charter, planned probes, and unverified hypotheses.`;
}

/**
 * The `explore.charter` skill — single-call v0.1 variant per the
 * BuildPlan W8-T2 risk note. Confidence function adapted from §12:
 *
 *   reported         = output.selfReportedConfidence
 *   charterRichness  = areas>=3 && oracles>=3            ? 1 : 0.7
 *   noteCoverage     = notes >= areasToProbe              ? 1 : 0.85
 *
 * noteCoverage replaces §12's `notes >= max(5, durationActual/30)`: the
 * model runs no session, so a duration it reports would be invented
 * (defect 10). One planned-probe note per area is what the prompt asks for.
 *
 * Plus a v0.1-specific guardrail factor:
 *
 *   findingsGrounded = every finding has non-empty reproSteps ? 1 : 0.7
 *
 * — added because the doc's failure-mode list flags "findings without
 * repro steps" as a real risk and the single-call variant is more
 * prone to it than a multi-turn variant would be.
 */
export const exploreCharterSkill: Skill<ExploreCharterInput, ExploreCharterOutput> = {
  id: 'explore.charter',
  phase: 'SPECIALIZED',
  description:
    'Generate an exploratory charter + planned probes + unverified hypotheses from a URL and one page snapshot (single call; no browser session is run).',
  // Tier 2 in v0.1 (Sonnet); v0.5 upgrades to Tier 1 (Opus) per the doc.
  modelTier: 2,
  inputSchema: ExploreCharterInput,
  outputSchema: ExploreCharterOutputSchema,
  // Per the doc: tools the skill MAY invoke. v0.1 doesn't actually
  // invoke them (single-call); declared so the McpClient enforcement
  // layer pre-approves them when v0.5 ships the multi-turn variant.
  allowedTools: [
    'playwright:navigate',
    'playwright:click',
    'playwright:fill',
    'playwright:get_dom',
    'playwright:get_url',
    'playwright:screenshot',
  ],
  systemPrompt: (ctx) => withUntrustedRule(buildSystemPrompt(ctx.projectMemory)),
  userPrompt: (_ctx, input) => buildUserPrompt(input),
  confidenceFn: (output, ctx) => {
    const reported = output.selfReportedConfidence;

    const charterRichness =
      output.charter.areasToProbe.length >= 3 && output.charter.oraclesToWatch.length >= 3
        ? 1
        : 0.7;

    const noteCoverage =
      output.sessionNotes.length >= output.charter.areasToProbe.length ? 1 : 0.85;

    // v0.1 hallucination guardrail: every finding must carry concrete
    // reproSteps. The Finding schema in shared/skill-io.ts types
    // reproSteps as `z.array(z.string())` — it does NOT enforce a
    // non-empty array, and even a non-empty array can hold empty-string
    // steps. So we downgrade confidence here when any finding lacks
    // real (non-blank) repro steps.
    const findingsGrounded =
      output.findings.length === 0 ||
      output.findings.every((f) => f.reproSteps.some((s) => s.trim().length > 0))
        ? 1
        : 0.7;

    void ctx;

    return Math.max(0, Math.min(1, reported * charterRichness * noteCoverage * findingsGrounded));
  },
};
