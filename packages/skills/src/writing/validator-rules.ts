import { z } from 'zod';

/**
 * Where test data may come from (v0.6 live benchmark: Claude Sonnet 5.5 and
 * GPT-6.1 Sol made tests read expected values from environment variables
 * nobody sets, so every generated test failed on its first run).
 */
export const TEST_DATA_RULES = `Test data (a generated test must run as written):
- Take every value a test needs from the DesignSpec, the captured pages or API contract, or a
  plain inline literal. Never make a test depend on an environment variable, file or other
  external data that nobody supplies; the only environment values allowed are the base URL
  and an auth token the API context names.
- When the exact expected values are not known (the contract gives a shape, not the data),
  assert what is known: status, content type, required fields, types and documented
  constraints. Do not invent exact values, and do not demand them from the environment.
- When a step needs a value that appears nowhere (a path, an id), use the most direct reading
  of the scenario and list the assumption in \`qairaMdSuggestions\`.`;

/**
 * The generated-test validator's rules (runtime validation/static-checks.ts),
 * stated in the writer prompts so the first attempt complies (live test H2:
 * loop-built titles, `.catch(() => {})` and `waitForTimeout` each cost a whole
 * workflow).
 */
export const VALIDATOR_RULES = `Generated-test validator (Qaira rejects code that breaks these rules):
- Literal test titles: \`test('S1: …', async ({ page }) => { … })\` — a plain string title and an
  inline callback. Never build tests in a loop, from an array, or with a template-string title;
  write one \`test(...)\` per scenario.
- No fixed delays: no \`page.waitForTimeout(...)\` or \`setTimeout\`. Wait for an observable
  condition instead (\`await expect(locator).toBeVisible()\`, \`page.waitForURL(...)\`,
  \`page.waitForResponse(...)\`).
- Never swallow errors: no \`.catch(() => {})\`, and no \`catch\` block that does not rethrow.
- No \`test.only\`, \`test.skip\`, \`test.fixme\` or \`test.fail\`.
- Every test asserts observed behaviour with at least one \`expect\` matcher; never assert a
  literal constant. At least one assertion must run on every path: not only inside an \`if\`,
  loop, \`catch\` or callback, and not after an early \`return\` (\`test.step\` bodies count).
- When a scenario cannot be implemented because something it needs does not exist (an
  undocumented status or error body, a missing fixture or setup endpoint), do not guess and
  do not skip it: make the test's first statement
  \`throw new Error('BLOCKED: <what is missing>');\`. Qaira reports it as blocked, a coverage
  gap, not as an application failure. Never block a scenario you can implement.
- Assert the one outcome the scenario's oracle states. Never accept alternatives, such as
  \`expect([200, 404]).toContain(response.status())\` or \`expect(a || b)\`: a test that passes
  either way checks nothing.
- No \`// @ts-ignore\`, \`// @ts-nocheck\`, \`// @ts-expect-error\`, triple-slash references,
  \`declare\` blocks, \`require(...)\` or dynamic \`import(...)\`.`;

/**
 * Optional writer input for the one repair attempt after validation: the
 * previous files and the validator's findings (`file:line:col message (rule)`).
 */
export const WriteRepair = z.object({
  previousFiles: z.array(
    z.object({
      path: z.string(),
      kind: z.string(),
      contents: z.string(),
    }),
  ),
  problems: z.array(z.string()).min(1),
});
export type WriteRepair = z.infer<typeof WriteRepair>;

/** The user-prompt section for a repair attempt; empty when there is none. */
export function repairSection(repair: WriteRepair | undefined): string {
  if (repair === undefined) return '';
  const files = repair.previousFiles
    .map((f) => `--- ${f.path} (${f.kind})\n${f.contents}`)
    .join('\n\n');
  return `

REPAIR REQUEST — your previous files failed Qaira's generated-test validator:
${repair.problems.map((p) => `- ${p}`).join('\n')}

Return the COMPLETE corrected file set (every file, including unchanged ones). Fix every problem
above without dropping a scenario or weakening an assertion.

Previous files:
${files}`;
}
