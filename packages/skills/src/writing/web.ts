import path from 'node:path';
import { z } from 'zod';
import {
  DesignSpec,
  WriteOutput as WriteOutputSchema,
  verifyLocatorsAcrossSnapshots,
  type WriteOutput,
} from '@qaira/shared';
import type { Skill } from '@qaira/runtime';
import { TEST_DATA_RULES, VALIDATOR_RULES, WriteRepair, repairSection } from './validator-rules.js';
import { untrusted, UNTRUSTED_RULE } from '../untrusted.js';

/**
 * Input schema for the `write.web` skill, verbatim from
 * QAIRA_SkillPromptLibrary.md §6.
 *
 *   designSpec:   the DesignSpec produced by design.web (validated)
 *   appContext:   project-level hints
 *     - baseUrl:             optional base URL (template-time only)
 *     - locatorPreference:   ordered preference list
 *                            (default ['data-testid', 'role', 'text'])
 *     - knownSelectors:      list from QAIRA.md (default [])
 *     - pomMode:             page-object-model mode ('off' | 'auto' | 'on')
 *     - framework:           literal "playwright" (writer-skill is web only)
 *   testDir:      directory to emit specs into (default "tests")
 *
 * Note: the @qaira/shared `DesignSpec` schema is reused for the
 * designSpec field rather than re-deriving from `DesignWebOutput.shape` —
 * the two are equivalent today and the shared form is more stable across
 * Zod's dual v3/v4 internal shapes.
 */
const PageSnapshot = z.object({
  url: z.string(),
  html: z.string().optional(),
  accessibilityTree: z.unknown().optional(),
});
type PageSnapshot = z.infer<typeof PageSnapshot>;

const ProjectFixturesInput = z.object({
  module: z.string(),
  fixtures: z.array(z.object({ name: z.string(), type: z.string() })),
  exportsExpect: z.boolean(),
});
type ProjectFixturesInput = z.infer<typeof ProjectFixturesInput>;

/**
 * Prompt block telling the writer to import the project's fixtures module.
 * Empty without one, so prompts for projects without fixtures are unchanged.
 */
export function projectFixturesBlock(
  fixtures: ProjectFixturesInput | undefined,
  testDir: string,
): string {
  if (fixtures === undefined) return '';
  const target = fixtures.module.replace(/\.ts$/u, '');
  // A spec at {testDir}/{suiteName}/x.spec.ts: one directory below testDir.
  let example = path.posix.relative(`${testDir}/suite`, target);
  if (!example.startsWith('.')) example = `./${example}`;
  const list =
    fixtures.fixtures.length === 0
      ? "  (no fixtures beyond Playwright's own)"
      : fixtures.fixtures.map((f) => `  - \`${f.name}\`: ${f.type}`).join('\n');
  const expectLine = fixtures.exportsExpect
    ? `\`import { test, expect } from '${example}';\``
    : `\`import { test } from '${example}';\` and \`import { expect } from '@playwright/test';\``;
  return `
- PROJECT FIXTURES: this project extends Playwright's \`test\` in \`${fixtures.module}\`.
  Every spec MUST import \`test\` from that module, never from \`@playwright/test\`.
  Use a relative path without the .ts extension, computed from the spec's own
  directory; a spec at \`${testDir}/<suiteName>/x.spec.ts\` writes ${expectLine}
  Its fixtures, beside Playwright's own (\`page\`, \`request\`, …):
${list}
  Use a fixture when it provides what a scenario needs (e.g. an already signed-in
  page instead of signing in through the UI), unless that step is what the
  scenario tests. Do not redefine or re-extend these fixtures.`;
}

const ProjectHelpersInput = z.array(z.object({ module: z.string(), exports: z.array(z.string()) }));
type ProjectHelpersInput = z.infer<typeof ProjectHelpersInput>;

/**
 * Prompt block listing the project's helper modules so the writer reuses them.
 * Empty without any, so prompts for projects without helpers are unchanged.
 */
export function projectHelpersBlock(
  helpers: ProjectHelpersInput | undefined,
  testDir: string,
): string {
  if (helpers === undefined || helpers.length === 0) return '';
  const first = helpers[0]!.module.replace(/\.ts$/u, '');
  // A spec at {testDir}/{suiteName}/x.spec.ts: one directory below testDir.
  let example = path.posix.relative(`${testDir}/suite`, first);
  if (!example.startsWith('.')) example = `./${example}`;
  const modules = helpers
    .map((h) => {
      const exports =
        h.exports.length === 0
          ? '    (no runtime exports)'
          : h.exports.map((e) => `    - ${e}`).join('\n');
      return `  \`${h.module}\`:\n${exports}`;
    })
    .join('\n');
  return `
- PROJECT HELPERS: this project already has the modules below (page objects, data
  builders, API clients). Reuse them instead of writing your own for the same page or
  task; generate a page object only for a page no helper covers. Importing them is an
  exception to the imports policy. Use a relative path without the .ts extension,
  computed from the spec's own directory; a spec at \`${testDir}/<suiteName>/x.spec.ts\`
  imports \`${helpers[0]!.module}\` from \`'${example}'\`. Call them exactly as their
  signatures allow, and do not edit or re-declare them. Their exports:
${modules}`;
}

export const WriteWebInput = z.object({
  designSpec: DesignSpec,
  appContext: z.object({
    baseUrl: z.string().optional(),
    locatorPreference: z.array(z.string()).default(['data-testid', 'role', 'text']),
    knownSelectors: z.array(z.string()).default([]),
    pomMode: z.enum(['off', 'auto', 'on']).default('auto'),
    framework: z.literal('playwright'),
    // The HTML attribute Playwright's getByTestId() resolves against.
    // Defaults to Playwright's own default (`data-testid`); when the app
    // uses something else (e.g. `data-test`), the generated spec must set
    // it via `test.use({ testIdAttribute })` or getByTestId finds nothing.
    testIdAttribute: z.string().default('data-testid'),
    // 0.5: DOM grounding. When the orchestrator has a baseUrl, it
    // captures the live page (same headless snapshot heal.locator uses)
    // and threads it in here so the writer generates locators against
    // REAL elements instead of guessing from the DesignSpec's text hints.
    // Optional: API tests and no-baseUrl runs omit it and the writer
    // behaves byte-for-byte as before. Same shape as HealLocatorInput's
    // pageSnapshot so both paths share the capture infrastructure.
    pageSnapshot: PageSnapshot.optional(),
    // Defect 17: every captured page the scenarios reach (start page first).
    // When present it supersedes `pageSnapshot` for the prompt and the
    // locator check, so a scenario ending on a second page is grounded too.
    pageSnapshots: z.array(PageSnapshot).optional(),
    // v0.6: the project's Playwright fixtures module (`testing.fixtures`),
    // read from its types by `qaira test`. Specs import `test` from it and
    // use its fixtures, e.g. a signed-in page instead of logging in again.
    projectFixtures: ProjectFixturesInput.optional(),
    // v0.6: the project's helper modules (`testing.helpers`), exports read
    // from their types by `qaira test`, so specs reuse them.
    projectHelpers: ProjectHelpersInput.optional(),
  }),
  testDir: z.string().default('tests'),
  // One repair attempt after validation (live test H2).
  repair: WriteRepair.optional(),
});
export type WriteWebInput = z.infer<typeof WriteWebInput>;

/**
 * Max chars of captured HTML surfaced to write.web. Mirrors
 * HEAL_LOCATOR_HTML_MAX_CHARS — the writer needs only enough structure to
 * see which elements exist and which locators are unique, not the whole
 * document. The orchestrator pre-truncates at capture time
 * (PAGE_CAPTURE_HTML_MAX_CHARS), but we re-clamp here so a caller passing
 * an over-budget snapshot directly still stays inside the token budget.
 */
export const WRITE_WEB_HTML_MAX_CHARS = 50_000;

// ── Header injection ──────────────────────────────────────────────────

/**
 * Placeholder tokens the LLM emits in the generated-file header — the
 * runtime substitutes them just before writing to disk so the
 * deterministic test goldens don't have a moving workflow ID baked into
 * them. Per CLAUDE.md hard-rule §6, every generated test file carries a
 * Qaira-generated header.
 */
export const HEADER_PLACEHOLDERS = {
  version: '<qaira-version will be filled by runtime>',
  workflowId: '<ulid will be filled by runtime>',
  generatedAt: '<iso-8601 will be filled by runtime>',
  designSpecPath: '<workflow-id>',
} as const;

/**
 * Replace the workflow / timestamp / designSpec-path placeholders in a
 * single generated file's contents. No-ops if the file already lacks
 * placeholders (idempotent on already-injected files). The runtime
 * calls this once per file when persisting write.web output.
 */
export function injectGeneratedFileHeader(
  contents: string,
  workflowId: string,
  generatedAtIso: string,
  qairaVersion: string,
): string {
  return contents
    .split(HEADER_PLACEHOLDERS.version)
    .join(qairaVersion)
    .split(HEADER_PLACEHOLDERS.workflowId)
    .join(workflowId)
    .split(HEADER_PLACEHOLDERS.generatedAt)
    .join(generatedAtIso)
    .split(HEADER_PLACEHOLDERS.designSpecPath)
    .join(workflowId);
}

/**
 * F1 (post-W12 improvement): scan a generated test file for `import`
 * statements that pull in packages users may not have installed.
 * Returns the offending bare-module specifiers. Local imports
 * (./foo, ../foo) and the @playwright/test allow-list pass through.
 *
 * The IMPORTS POLICY in the system prompt forbids these — this is
 * the runtime check that the model behaved. When the model breaks
 * policy anyway (it happens), the CLI surfaces a warning so the
 * user can run `npm i -D <pkg>` before executing the spec, instead
 * of hitting the failure mid-run.
 */
const IMPORT_ALLOW_LIST: readonly string[] = ['@playwright/test'];

/**
 * Scan generated spec CONTENTS (not the model's self-reported metadata)
 * for the two oracles Qaira promises every generated test honours:
 *   - at least one assertion (`expect(`) per spec file, and
 *   - the scenario IDs the file CLAIMS to cover actually appear somewhere
 *     in its text (a header comment, test title, etc.).
 *
 * Returns the facts; the confidence function decides how to weight them.
 * Pure + content-based, so a model can't satisfy it by lying in
 * `scenarioIds` while emitting empty test bodies.
 */
export interface GeneratedTestScan {
  /** Spec-kind files (kind==='spec') that contain no `expect(` at all. */
  specFilesWithoutAssertions: string[];
  /** Total number of spec-kind files scanned. */
  specFileCount: number;
  /** Claimed scenario IDs whose text appears in NO file's contents. */
  unreferencedScenarioIds: string[];
}

/** Matches an assertion call: `expect(` or `await expect(`. */
const ASSERTION_RE = /\bexpect\s*\(/;

export function scanGeneratedTests(
  files: ReadonlyArray<{ path: string; contents: string; kind: string; scenarioIds: string[] }>,
  designedScenarioIds: readonly string[],
): GeneratedTestScan {
  const specFiles = files.filter((f) => f.kind === 'spec');
  const specFilesWithoutAssertions = specFiles
    .filter((f) => !ASSERTION_RE.test(f.contents))
    .map((f) => f.path);

  // A claimed scenario id is "referenced" only if its literal text shows
  // up in SOME file's contents — not merely declared in the scenarioIds
  // array. Spec generators echo the id into a header/test-title comment.
  const allContents = files.map((f) => f.contents).join('\n');
  const claimed = new Set(files.flatMap((f) => f.scenarioIds));
  const unreferencedScenarioIds = [...claimed].filter((id) => !allContents.includes(id)).sort();

  // Also flag designed ids that were claimed-covered but whose text is
  // absent (a model can claim coverage of a scenario it never wrote).
  for (const id of designedScenarioIds) {
    if (claimed.has(id) && !allContents.includes(id) && !unreferencedScenarioIds.includes(id)) {
      unreferencedScenarioIds.push(id);
    }
  }

  return {
    specFilesWithoutAssertions,
    specFileCount: specFiles.length,
    unreferencedScenarioIds: unreferencedScenarioIds.sort(),
  };
}

export function detectDisallowedImports(contents: string): string[] {
  // Match: import … from 'pkg', import 'pkg', import('pkg'), require('pkg').
  // We scan for the bare specifier inside the quotes.
  const specifiers = new Set<string>();
  const re =
    /(?:import|require)[\s\S]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const m of contents.matchAll(re)) {
    const spec = m[1] ?? m[2] ?? m[3] ?? '';
    if (spec.length === 0) continue;
    // Skip local imports.
    if (spec.startsWith('.') || spec.startsWith('/')) continue;
    // Skip Node built-ins (node:fs, node:crypto, etc.) — Playwright
    // specs occasionally use these for fixtures.
    if (spec.startsWith('node:')) continue;
    // Skip @playwright/* (allow-list covers @playwright/test; we
    // also allow @playwright/anything else since it's the runtime).
    if (spec === '@playwright/test' || spec.startsWith('@playwright/')) continue;
    if (IMPORT_ALLOW_LIST.includes(spec)) continue;
    specifiers.add(spec);
  }
  return [...specifiers].sort();
}

// ── Prompts ────────────────────────────────────────────────────────────

/**
 * Truncate captured HTML to the write.web budget. Adds a trailing
 * sentinel so the model knows the page view is partial.
 */
export function truncateHtmlForWriting(html: string, maxChars = WRITE_WEB_HTML_MAX_CHARS): string {
  if (html.length <= maxChars) return html;
  return html.slice(0, maxChars) + '\n<!-- truncated -->';
}

/**
 * Render the "REAL PAGE ELEMENTS" grounding block from a captured page
 * snapshot. Empty string when no snapshot is present (preserving the
 * pre-0.5 blind-generation behaviour byte-for-byte). When present, the
 * block tells the writer to PREFER verified-present locators and to never
 * disambiguate with `.nth()` — the exact failure mode (a guessed
 * `.nth(0)` grabbing the site logo) that DOM grounding exists to kill.
 */
export function buildPageGroundingBlock(
  snapshot: PageSnapshot | undefined,
  snapshots?: readonly PageSnapshot[],
): string {
  const pages =
    snapshots !== undefined && snapshots.length > 0 ? snapshots : snapshot ? [snapshot] : [];
  if (pages.length === 0) return '';
  // Several pages share the single-page HTML budget so the prompt doesn't grow
  // with the page count.
  const htmlBudget = Math.floor(WRITE_WEB_HTML_MAX_CHARS / pages.length);
  const renderPage = (page: PageSnapshot): { html: string; a11y: string } => ({
    html: page.html ? truncateHtmlForWriting(page.html, htmlBudget) : '(no HTML captured)',
    a11y:
      page.accessibilityTree !== undefined
        ? JSON.stringify(page.accessibilityTree, null, 2)
        : '(no accessibility tree captured)',
  });
  const intro =
    pages.length === 1
      ? `REAL PAGE ELEMENTS (captured live from ${pages[0]!.url}):
The HTML and accessibility tree below are the ACTUAL target page. Treat them`
      : `REAL PAGE ELEMENTS (captured live from ${pages.length} pages: ${pages.map((p) => p.url).join(', ')}):
The HTML and accessibility trees below are the ACTUAL target pages. A scenario
may start on one page and continue on another: target each element on the page
where the step happens. Treat them`;
  const body = pages
    .map((page) => {
      const { html, a11y } = renderPage(page);
      const heading = pages.length === 1 ? '' : `\n\n=== Page: ${page.url} ===`;
      return `${heading}

Page HTML (truncated):
${untrusted('page-html', html)}

Accessibility tree:
${untrusted('accessibility-tree', a11y)}`;
    })
    .join('');
  return `

${intro}
as ground truth for locators only: they override any locator hint in the
DesignSpec that conflicts, but they never change what a test asserts — the
scenario's oracle does. If the page contradicts an oracle, the test should fail.
- Generate every locator against an element you can SEE here. Do NOT invent
  test-ids, roles, or text that do not appear below.
- Prefer a locator that matches EXACTLY ONE element. If the obvious locator
  matches several (e.g. several elements share the same role+name), narrow it
  with a containing region (\`getByRole('navigation').getByRole('link', …)\`),
  a more specific accessible name, or \`.filter({ hasText })\` — do NOT reach
  for \`.nth(n)\` or \`.first()\` to paper over an ambiguous match.
- If a DesignSpec step needs an element that is NOT on any captured page, write
  the step from the DesignSpec's own hint (never \`test.fixme\` or \`test.skip\`: the
  validator rejects disabled tests) and list it in \`qairaMdSuggestions\` as an
  ungrounded step, naming the scenario and the element.${body}${UNTRUSTED_RULE}`;
}

function buildSystemPrompt(
  projectMemory: string,
  locatorPreference: readonly string[],
  knownSelectors: readonly string[],
  testIdAttribute: string,
  pageSnapshot: PageSnapshot | undefined,
  pageSnapshots: readonly PageSnapshot[] | undefined,
  fixturesBlock = '',
): string {
  // Verbatim from QAIRA_SkillPromptLibrary.md §6 with `{project_memory}`,
  // `{locator_preference}`, and `{known_selectors}` substituted.
  const knownSelectorsRendered = knownSelectors.length === 0 ? '(none)' : knownSelectors.join(', ');
  // Playwright's getByTestId() resolves `data-testid` by default. When the
  // project uses a different attribute, the generated spec MUST declare it
  // or every getByTestId locator silently finds nothing (30s timeouts).
  // Treat missing/empty/default as the Playwright default (no instruction).
  const testIdBlock =
    !testIdAttribute || testIdAttribute === 'data-testid'
      ? ''
      : `
- TEST-ID ATTRIBUTE: this project's test ids use the \`${testIdAttribute}\` attribute,
  NOT Playwright's default \`data-testid\`. Every generated spec file that uses
  \`getByTestId(...)\` MUST set this at the top of the file (inside the describe
  block is fine), so the locators resolve:
    \`test.use({ testIdAttribute: '${testIdAttribute}' });\`
  Emit this exactly once per spec file. Do NOT add it to page-object files.`;
  return `You are a Playwright test author. You translate a DesignSpec into runnable TypeScript
test code. You do NOT design new tests, do NOT add scenarios beyond what's in the
DesignSpec, do NOT skip scenarios.

Output requirements:
- One spec file per scenario group (typically per suite). File naming:
  \`{testDir}/{suiteName}/{kebab-case-feature}.spec.ts\`
- Each test maps 1:1 to a Scenario in the DesignSpec, with the same \`id\` in the test name:
  \`test("S1: User signs up successfully", async ({ page }) => { ... })\`
- Use Playwright's built-in test runner (\`@playwright/test\`).
- All tests MUST use locators following the locatorPreference order. First-choice:
  \`page.getByTestId(...)\`. NEVER use \`#id\`, \`[name="..."]\`, or CSS class
  selectors if a data-testid is present in knownSelectors or the project's
  conventions. Fall back through the list only when the preferred type is
  genuinely unavailable on the page.${testIdBlock}${fixturesBlock}
- Page Object Model: use when scenarios share setup/interactions (more than 2 scenarios
  hitting the same page). Single-scenario specs do not need POMs.
- Use \`expect\` for oracles. Each scenario must have at least one expect.
- Assert the scenario's oracle exactly as the DesignSpec states it. If the page (or the
  captured snapshot) appears to contradict the oracle, still write the assertion to the
  oracle — the failing test is the finding — and add a note to \`qairaMdSuggestions\`
  naming the scenario and the contradiction. Never weaken an assertion so it passes
  against the current page (e.g. replacing a text, URL or state check with a visibility check).
- Label scenarios: assert real association — \`page.getByLabel('Email')\`, a \`<label for>\`
  or wrapping \`<label>\` locator, or \`toHaveAttribute('aria-labelledby' | 'aria-label', …)\`.
  \`getByRole(…, { name })\` and \`toHaveAccessibleName\` alone are NOT enough: the computed
  name falls back to the placeholder, so they pass on inputs that have no label at all.
- The test title must describe what its assertions check; do not claim a state (redirect,
  greeting, disabled, value…) the test only checks for visibility.
- Navigate with relative paths — \`page.goto('/login')\`, \`expect(page).toHaveURL('/dashboard')\`.
  Never hard-code the app base URL or any environment origin: Playwright's \`baseURL\`
  supplies it, so the same suite runs locally, on staging and in CI.
- **IMPORTS POLICY (strict): Only import from \`@playwright/test\` and from sibling
  files you yourself generate in this batch (e.g. \`./SignInPage.po\`). Do NOT import
  third-party packages like \`@faker-js/faker\`, \`dayjs\`, \`zod\`, etc. — users
  haven't installed them. If you need test data, use plain inline literals
  (\`'alice@qaira.test'\`, \`'super-secret'\`) or a generated fixture helper.**
- Test data: use plain inline literals. Do NOT hardcode PII. For data you make up, do NOT
  use real-looking emails — use \`*@qaira.test\` (the qaira.test TLD is RFC-6761 reserved
  for testing). When the description, DesignSpec or a captured page gives the app's own
  test account or values (e.g. a demo login), use them exactly: a made-up account cannot
  sign in.
- Header comment on every generated file (emit literally; the runtime
  fills the placeholder tokens):

// Generated by Qaira v${HEADER_PLACEHOLDERS.version} (workflow: ${HEADER_PLACEHOLDERS.workflowId})
// Generated at: ${HEADER_PLACEHOLDERS.generatedAt}
// DesignSpec: .qaira/specs/${HEADER_PLACEHOLDERS.designSpecPath}/DesignSpec.json
// Edit freely — Qaira will preserve manual changes when re-generating.

- If a Scenario step references a selector that is not in knownSelectors and not
  derivable, still write the step from the DesignSpec's hint and list it in
  \`qairaMdSuggestions\` as an ungrounded step. Never use \`test.fixme\` or \`test.skip\`:
  the generated-test validator rejects disabled tests.

${VALIDATOR_RULES}

${TEST_DATA_RULES}

Code quality:
- TypeScript strict-mode compatible.
- No \`any\`. Use \`Locator\`, \`Page\`, \`Response\` types.
- Use \`test.describe\` blocks per suite.
- Use \`test.beforeEach\` for repeated setup.
- Web-first assertions: \`expect(locator).toBeVisible()\` not \`expect(await locator.isVisible()).toBe(true)\`.

Project context:
${projectMemory}

Locator preference order: ${locatorPreference.join(', ')}
Known selectors (use these where applicable): ${knownSelectorsRendered}${buildPageGroundingBlock(pageSnapshot, pageSnapshots)}

Output via the \`submit\` tool.`;
}

function buildUserPrompt(input: WriteWebInput): string {
  const designSpecJson = JSON.stringify(input.designSpec, null, 2);
  const baseUrl = input.appContext.baseUrl ?? '(unspecified)';
  return `DesignSpec to implement:
${designSpecJson}

App base URL: ${baseUrl} (Playwright's baseURL; navigate with relative paths, never this origin)
Test directory: ${input.testDir}
Page Object Model mode: ${input.appContext.pomMode}

Generate Playwright TypeScript code implementing exactly the scenarios in the DesignSpec.${repairSection(input.repair)}`;
}

/**
 * The `write.web` skill — verbatim from QAIRA_SkillPromptLibrary.md §6,
 * with the A5 confidence-function signature (output, ctx) per
 * Architecture §6.1.
 *
 * Confidence function (faithfully reproduced from the §6 inline snippet):
 *
 *   reported       = output.selfReportedConfidence
 *   coverage       = |designed ∩ referenced| / |designed|
 *                    where designed = ids in DesignSpec.scenarios,
 *                    referenced = ids cited in any file's scenarioIds
 *   noSilentDrops  = coverage === 1 ? 1 : 0.6
 *   confidence     = clamp01(reported * noSilentDrops)
 *
 * The 0.6 floor on dropped scenarios is intentionally harsh: silently
 * skipping a designed scenario is the worst failure mode for this skill.
 */
export const writeWebSkill: Skill<WriteWebInput, WriteOutput> = {
  id: 'write.web',
  phase: 'WRITING',
  description:
    'Translate a web DesignSpec into runnable Playwright TypeScript code (no new design).',
  modelTier: 2,
  inputSchema: WriteWebInput,
  outputSchema: WriteOutputSchema,
  allowedTools: [],
  systemPrompt: (ctx, input) =>
    buildSystemPrompt(
      ctx.projectMemory,
      input.appContext.locatorPreference,
      input.appContext.knownSelectors,
      input.appContext.testIdAttribute,
      input.appContext.pageSnapshot,
      input.appContext.pageSnapshots,
      projectFixturesBlock(input.appContext.projectFixtures, input.testDir) +
        projectHelpersBlock(input.appContext.projectHelpers, input.testDir),
    ),
  userPrompt: (_ctx, input) => buildUserPrompt(input),
  confidenceFn: (output, ctx) => {
    const reported = output.selfReportedConfidence;
    const designedIds = ctx.input.designSpec.scenarios.map((s) => s.id);
    const referencedIds = new Set(output.files.flatMap((f) => f.scenarioIds));
    const coverage =
      designedIds.length === 0
        ? 1
        : designedIds.filter((id) => referencedIds.has(id)).length / designedIds.length;
    const noSilentDrops = coverage === 1 ? 1 : 0.6;

    // Verify the ARTIFACT, not just self-reported metadata: every spec file
    // must contain ≥1 assertion, and a claimed scenario id must actually
    // appear in the generated text (catches "I covered it" with empty
    // bodies). Both are CLAUDE.md oracles, previously only prompt-stated.
    const scan = scanGeneratedTests(output.files, designedIds);
    const assertionsPresent =
      scan.specFileCount === 0 || scan.specFilesWithoutAssertions.length === 0 ? 1 : 0.6;
    const idsInContents = scan.unreferencedScenarioIds.length === 0 ? 1 : 0.7;

    // 0.5 DOM grounding: when a page snapshot was supplied, the writer had
    // the real DOM and should not have produced a locator matching zero or
    // many elements. If it did, it ignored the ground truth — dent
    // confidence so the gate engine is more likely to surface it for
    // review. Skipped entirely when no snapshot was captured (API tests /
    // no-baseUrl runs), so non-grounded generation is unaffected.
    // A locator counts as verified if it resolves on any captured page.
    const { pageSnapshot, pageSnapshots } = ctx.input.appContext;
    const snapshots =
      pageSnapshots !== undefined && pageSnapshots.length > 0
        ? pageSnapshots
        : pageSnapshot !== undefined
          ? [pageSnapshot]
          : [];
    let locatorsVerified = 1;
    if (snapshots.length > 0) {
      const allSpecText = output.files
        .filter((f) => f.kind === 'spec')
        .map((f) => f.contents)
        .join('\n');
      const v = verifyLocatorsAcrossSnapshots(allSpecText, snapshots);
      // Only penalize once the check actually examined something, and
      // scale the penalty: a single ambiguous locator shouldn't tank an
      // otherwise-good suite, but several broken ones should.
      const checked = v.okCount + v.problems.length;
      if (checked > 0 && v.problems.length > 0) {
        const badRatio = v.problems.length / checked;
        locatorsVerified = Math.max(0.5, 1 - badRatio);
      }
    }

    return Math.max(
      0,
      Math.min(1, reported * noSilentDrops * assertionsPresent * idsInContents * locatorsVerified),
    );
  },
};
