import { z } from 'zod';
import {
  HealLocatorOutput as HealLocatorOutputSchema,
  type HealLocatorOutput,
} from '@qaira/shared';
import { narrowLocatorPatch, type Skill } from '@qaira/runtime';
import { untrusted, withUntrustedRule } from '../untrusted.js';

/**
 * Maximum number of HTML characters surfaced to the LLM, per the
 * BuildPlan W5-T1 task: "Page snapshot input: HTML truncated to 50KB".
 * Truncation is applied in the user-prompt composer so the schema
 * still accepts arbitrarily large input — the caller doesn't have to
 * pre-truncate, and the skill always stays inside its budget. 50KB
 * is the doc's quoted budget; we use 50_000 chars (≈ 50KB at one byte
 * per ASCII char) for predictability across multibyte content.
 */
export const HEAL_LOCATOR_HTML_MAX_CHARS = 50_000;

/**
 * Input schema for the `heal.locator` skill, verbatim from
 * QAIRA_SkillPromptLibrary.md §10.
 *
 *   testFile:        path to the failing spec file
 *   failingTest:     metadata about the failing test row + the locator
 *                    expression that broke
 *   pageSnapshot:    captured page state at failure time —
 *                    html / accessibilityTree / screenshot, plus url
 *   locatorPreference: ordered preference list from QAIRA.md
 */
export const HealLocatorInput = z.object({
  testFile: z.string(),
  failingTest: z.object({
    name: z.string(),
    failingLine: z.number(),
    locatorExpression: z.string(),
    errorMessage: z.string(),
  }),
  pageSnapshot: z.object({
    url: z.string(),
    html: z.string().optional(),
    accessibilityTree: z.unknown().optional(),
    screenshot: z.string().optional(),
  }),
  locatorPreference: z.array(z.string()),
  // Accessibility snapshot of the page the test was actually on when it
  // failed (Playwright's error-context). The captured pageSnapshot is the
  // app's base URL, which may be a different page (OpenAI live run).
  pageAtFailure: z.string().optional(),
  // The spec and the files it imports (page objects), so oldLocator can be
  // copied verbatim from where it is defined (live test H4).
  sourceFiles: z.array(z.object({ path: z.string(), contents: z.string() })).optional(),
});
export type HealLocatorInput = z.infer<typeof HealLocatorInput>;

function buildSystemPrompt(locatorPreference: readonly string[]): string {
  // Verbatim from QAIRA_SkillPromptLibrary.md §10 with `{locator_preference}`
  // substituted.
  return `You are a senior Playwright test maintainer. A locator has stopped matching.
Diagnose what changed and propose a fix.

Inputs you have:
- The failing locator expression
- The current page HTML (truncated)
- The accessibility tree (if available)
- The locatorPreference order from the project
- The error message

Diagnose by working through these in order:
1. Did the testid change? Look for similar testid values in the HTML. If a clear
   replacement exists (e.g., \`data-testid="signup-submit"\` → \`data-testid="submit-signup"\`),
   propose the new one.
2. Was the structure rearranged? Look for the same accessible text/role inside a
   different parent. Use a more robust selector (e.g., \`getByRole('button', { name: 'Sign up' })\`).
3. Is the locator right but timing is the issue? If HTML shows the element exists but
   inside a deferred-render container, propose adding \`await expect(locator).toBeVisible({ timeout: 10000 })\`.
4. Are multiple matches now? Add filtering or \`.first()\` only with explanation.
5. None of the above? Return fixKind: "no_fix_found" with detailed reasoning.

Confidence guidance:
- > 0.9: testid changed by 1-2 chars, exact match found
- 0.75–0.9: alternative selector found via role/text, but is more brittle than testid
- 0.5–0.75: candidate exists but DOM is ambiguous
- < 0.5: do not propose; return "no_fix_found"

applyRecommendation:
- auto_apply: only if confidence > 0.85 AND fixKind is "selector_updated"
- human_review: confidence 0.6-0.85, OR fixKind is "alternative_strategy", "wait_added" or "structure_changed"
- do_not_apply: confidence < 0.6 OR fixKind is "no_fix_found"

Locator preference (use earliest preference that's reliable): ${locatorPreference.join(', ')}

Patch rules (Qaira replaces oldLocator with newLocator as text, in one file):
- oldLocator: copy the failing locator expression EXACTLY as it is written in the source files
  (for example \`this.page.getByTestId('login')\` in a page object), so it is found once.
- newLocator: a Playwright locator expression with the same root (\`page.\` or \`this.page.\`) —
  never \`waitForSelector\`, \`waitFor\`, \`expect(...)\` or any other statement. A timing problem
  is fixKind "wait_added", which Qaira never applies automatically.

Output via the \`submit\` tool.`;
}

/**
 * Truncate an HTML blob to the configured budget. Adds a trailing
 * "<!-- truncated -->" sentinel so the LLM knows the input is not
 * complete and adjusts confidence accordingly.
 */
export function truncateHtml(html: string, maxChars = HEAL_LOCATOR_HTML_MAX_CHARS): string {
  if (html.length <= maxChars) return html;
  return html.slice(0, maxChars) + '\n<!-- truncated -->';
}

/** Max chars of each source file shown to the model. */
const HEAL_SOURCE_MAX_CHARS = 12_000;

function sourceSection(files: HealLocatorInput['sourceFiles']): string {
  if (files === undefined || files.length === 0) return '';
  const fence = '```';
  const blocks = files.map((f) => {
    const text =
      f.contents.length > HEAL_SOURCE_MAX_CHARS
        ? `${f.contents.slice(0, HEAL_SOURCE_MAX_CHARS)}\n// … truncated`
        : f.contents;
    return `--- ${f.path}\n${fence}ts\n${text}\n${fence}`;
  });
  return `\n\nSource files (the spec, then the files it imports):\n${blocks.join('\n\n')}`;
}

/**
 * Narrow a page-object proposal to its locator calls (see
 * `narrowLocatorPatch`), but only when the narrowed locator is still unique in
 * the file that holds the original text, so the substring patch stays exact.
 */
function narrowFix(output: HealLocatorOutput, input: HealLocatorInput): HealLocatorOutput {
  const narrowed = narrowLocatorPatch(output.fix);
  if (narrowed.oldLocator === output.fix.oldLocator) return output;
  const home = input.sourceFiles?.find((f) => f.contents.includes(output.fix.oldLocator));
  if (home !== undefined && home.contents.split(narrowed.oldLocator).length - 1 !== 1)
    return output;
  return { ...output, fix: { ...output.fix, ...narrowed } };
}

/** A selector fix whose replacement is a wait or assertion, not a locator. */
const NOT_A_LOCATOR = /\bwaitFor(?:Selector)?\s*\(|\bexpect\s*\(|;/u;

function buildUserPrompt(input: HealLocatorInput): string {
  const html = input.pageSnapshot.html ?? '(no HTML captured)';
  const truncated = truncateHtml(html);
  const a11y =
    input.pageSnapshot.accessibilityTree !== undefined
      ? JSON.stringify(input.pageSnapshot.accessibilityTree, null, 2)
      : '(no accessibility tree captured)';
  return `Test file: ${input.testFile}
Failing test: ${input.failingTest.name}
Failing locator: ${input.failingTest.locatorExpression}

Error:
${untrusted('error-message', input.failingTest.errorMessage)}

Captured page URL: ${input.pageSnapshot.url}
${input.pageAtFailure !== undefined ? `\nPage the test was on when it failed (accessibility snapshot; when it differs from the captured page, base the fix on this one):\n${untrusted('page-at-failure', input.pageAtFailure)}\n` : ''}
Page HTML (truncated):
${untrusted('page-html', truncated)}

Accessibility tree:
${untrusted('accessibility-tree', a11y)}

Locator preference: ${input.locatorPreference.join(', ')}${sourceSection(input.sourceFiles)}

Diagnose and propose a fix.`;
}

/**
 * The `heal.locator` skill — verbatim from QAIRA_SkillPromptLibrary.md
 * §10, with the A5 confidence-function signature `(output, ctx)` per
 * Architecture §6.1.
 *
 * Confidence function (faithfully reproduced from §10):
 *   reported = output.selfReportedConfidence
 *   fixConf  = output.fix.confidence
 *   sanity   = (fixKind === 'no_fix_found' && (reported > 0.5 || fixConf > 0.5)) ? 0.5 : 1
 *   confidence = clamp01(reported * fixConf * sanity)
 *
 * The `no_fix_found` sanity check is the BuildPlan W5-T1 exit
 * criterion: a "no fix found" verdict that nonetheless claims high
 * confidence is incoherent (the model is confident there's nothing to
 * fix but also confident in… what?). Penalise so downstream auto-apply
 * gates treat it as low-confidence.
 *
 * Patch-apply verification (W5-T2) — the runtime separately confirms
 * the proposed `newLocator` exists in the page snapshot before
 * writing to disk. That defence-in-depth check lives in the W5-T2
 * `applyLocatorFix` helper; this skill is purely diagnostic.
 */
export const healLocatorSkill: Skill<HealLocatorInput, HealLocatorOutput> = {
  id: 'heal.locator',
  phase: 'EXECUTION',
  description:
    'Diagnose a broken locator and propose a fix (selector_updated / alternative_strategy / wait_added / structure_changed / no_fix_found).',
  modelTier: 2,
  inputSchema: HealLocatorInput,
  outputSchema: HealLocatorOutputSchema,
  // The skill spec lists playwright:get_page_html / get_accessibility_tree
  // as allowedTools — those land with the MCP client in W8-T1. v0.1
  // pre-captures the snapshot in the caller and passes it via input,
  // so the skill itself runs without tool access for now.
  allowedTools: [],
  systemPrompt: (_ctx, input) => withUntrustedRule(buildSystemPrompt(input.locatorPreference)),
  userPrompt: (_ctx, input) => buildUserPrompt(input),
  normalizeOutput: narrowFix,
  confidenceFn: (output) => {
    const reported = output.selfReportedConfidence;
    const fixConf = output.fix.confidence;
    const sanity =
      output.fix.fixKind === 'no_fix_found' && (reported > 0.5 || fixConf > 0.5) ? 0.5 : 1;
    // A selector swap whose replacement is a wait or assertion cannot be
    // applied as a locator patch (live test H4); never let it auto-apply.
    const isSwap =
      output.fix.fixKind === 'selector_updated' || output.fix.fixKind === 'alternative_strategy';
    const locatorOnly = isSwap && NOT_A_LOCATOR.test(output.fix.newLocator) ? 0.3 : 1;
    return Math.max(0, Math.min(1, reported * fixConf * sanity * locatorOnly));
  },
};
