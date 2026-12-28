// One locator call, allowing one level of nested parentheses in its arguments
// (e.g. a regex name), optionally chained (`locator('#a').getByText('x')`).
const CALL = String.raw`(?:getBy(?:TestId|Role|Text|Label|Placeholder|AltText|Title)|locator)\((?:[^()]|\([^()]*\))*\)`;
const CHAIN = `${CALL}(?:\\.${CALL})*`;

const WAITING_FOR = new RegExp(`waiting for (${CHAIN})`, 'u');
const EXPECT_LOCATOR = new RegExp(`^\\s*Locator: (${CHAIN})`, 'mu');
const PAGE_CALL = new RegExp(`page\\.${CHAIN}`, 'u');

/**
 * Best-effort extraction of a Playwright locator expression from a
 * test failure's error message. Used to seed `heal.locator`'s
 * `failingTest.locatorExpression` hint — both by `qaira fix` (CLI) and
 * by the orchestrator's `healing` FSM state.
 *
 * The sources are tried from most to least authoritative: the call log's
 * "waiting for …" (the locator Playwright actually timed out on), an expect
 * error's "Locator: …" line, the code frame's marked (`>`) line, then any
 * `page.*` call. The code frame also shows neighbouring source lines, so
 * taking its first locator healed the wrong one (live finding Q1).
 *
 * Returns null when no recognisable expression is present (the heal
 * skill still has the full error message and can work without this
 * — it's a hint, not a hard input).
 */
export function extractLocatorFromError(errorMessage: string): string | null {
  const waiting = WAITING_FOR.exec(errorMessage);
  if (waiting?.[1] !== undefined) return `page.${waiting[1]}`;
  const expected = EXPECT_LOCATOR.exec(errorMessage);
  if (expected?.[1] !== undefined) return `page.${expected[1]}`;
  for (const line of errorMessage.split(/\r?\n/u)) {
    if (!line.trimStart().startsWith('>')) continue;
    const marked = PAGE_CALL.exec(line);
    if (marked !== null) return marked[0];
  }
  return PAGE_CALL.exec(errorMessage)?.[0] ?? null;
}
