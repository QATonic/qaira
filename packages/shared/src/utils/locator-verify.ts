/**
 * DOM-grounded locator verification (0.5).
 *
 * Lives in @qaira/shared because three packages need it: the `write.web`
 * skill folds it into its confidence function, the runtime writing handler
 * uses it to audit + warn, and the CLI surfaces the warning to the user.
 * It is pure, deterministic, and dependency-free — given generated spec
 * text and a captured page snapshot, it counts how many elements each
 * generated locator resolves to and flags the ones that match zero
 * (broken) or many (ambiguous — the `.nth(0)`-grabs-the-logo failure mode
 * that DOM grounding exists to kill).
 *
 * It is intentionally NOT a full Playwright locator engine: it models the
 * three common locator families (testId / role / text) with conservative
 * heuristics, and counts anything it can't model as `unchecked` rather
 * than risk a false "broken" warning.
 */

/** A captured page snapshot, as produced by the headless page-capture. */
export interface VerifiableSnapshot {
  html?: string | undefined;
  accessibilityTree?: unknown;
}

/**
 * One generated locator that did not resolve cleanly against the captured
 * page: it matched zero elements (`missing`) or more than one
 * (`ambiguous`). `count` is the attributed DOM-match count; `kind`
 * records which locator family was checked so a warning can be specific.
 */
export interface UnverifiedLocator {
  /** The locator expression as it appears in the generated spec. */
  expression: string;
  problem: 'missing' | 'ambiguous';
  count: number;
  kind: 'testid' | 'role' | 'text';
}

export interface LocatorVerification {
  /** Locators we checked that resolved to exactly one element. */
  okCount: number;
  /** Locators that matched zero or many elements. */
  problems: UnverifiedLocator[];
  /**
   * Locators we could not verify (CSS, chained, or shapes we don't model,
   * or any check skipped because the captured HTML was truncated). Not a
   * problem — just not covered. Surfaced so the check never claims more
   * confidence than it earned.
   */
  uncheckedCount: number;
}

/** `getByTestId('foo')` / `getByTestId("foo")` — capture the id literal. */
const GET_BY_TESTID_RE = /getByTestId\(\s*['"`]([^'"`]+)['"`]\s*\)/g;
/** `getByRole('button', { name: 'Sign in' })` — role + optional name. */
const GET_BY_ROLE_RE =
  /getByRole\(\s*['"`]([^'"`]+)['"`]\s*(?:,\s*\{[^}]*?name\s*:\s*['"`]([^'"`]+)['"`][^}]*\})?\s*\)/g;
/** `getByText('Add to cart')` — capture the text literal. */
const GET_BY_TEXT_RE = /getByText\(\s*['"`]([^'"`]+)['"`]/g;

/** `test.use({ testIdAttribute: 'data-test' })`, which write.web emits when not the default. */
const TEST_ID_ATTRIBUTE_RE = /testIdAttribute\s*:\s*['"`]([^'"`]+)['"`]/;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Count elements whose `attribute` is exactly `value` in the HTML. */
function countAttribute(html: string, attribute: string, value: string): number {
  const re = new RegExp(
    `(?<![\\w-])${escapeRegExp(attribute)}\\s*=\\s*(?:"${escapeRegExp(value)}"|'${escapeRegExp(value)}')`,
    'gi',
  );
  return [...html.matchAll(re)].length;
}

/** Count non-overlapping occurrences of `needle` (literal) in `hay`. */
function countOccurrences(hay: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const idx = hay.indexOf(needle, from);
    if (idx < 0) break;
    count += 1;
    from = idx + needle.length;
  }
  return count;
}

/**
 * Recursively collect `{role, name}` pairs from a Playwright accessibility
 * snapshot (the `{role, name, children}` tree shape). Used to verify
 * role-based locators without a full ARIA engine.
 */
function collectA11yNodes(tree: unknown, out: Array<{ role: string; name: string }>): void {
  if (tree === null || typeof tree !== 'object') return;
  const node = tree as { role?: unknown; name?: unknown; children?: unknown };
  if (typeof node.role === 'string') {
    out.push({ role: node.role, name: typeof node.name === 'string' ? node.name : '' });
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) collectA11yNodes(child, out);
  }
}

/**
 * Scan generated spec text for the three common locator families and
 * count how many elements each resolves to in the captured page (HTML for
 * test-ids/text, accessibility tree for roles). Flags any locator
 * matching 0 elements (broken) or >1 (ambiguous). Best-effort and
 * deterministic: a locator shape we don't model is counted as
 * `unchecked`, never a problem — a false "broken" warning would be worse
 * than silence.
 *
 * Conservative on roles: Playwright's accessible-name matching is fuzzier
 * than exact equality, so a role+name locator is flagged `missing` only
 * when NO node shares that role at all, and `ambiguous` only when multiple
 * nodes match role AND name exactly.
 */
export function verifyLocatorsAgainstSnapshot(
  specContents: string,
  snapshot: VerifiableSnapshot | undefined,
): LocatorVerification {
  if (snapshot === undefined) {
    return { okCount: 0, problems: [], uncheckedCount: 0 };
  }
  const html = snapshot.html ?? '';
  const truncated = html.includes('<!-- truncated -->');
  const a11yNodes: Array<{ role: string; name: string }> = [];
  collectA11yNodes(snapshot.accessibilityTree, a11yNodes);

  const problems: UnverifiedLocator[] = [];
  let okCount = 0;
  let uncheckedCount = 0;

  // — Test-id locators. Playwright's getByTestId matches only the configured
  //   attribute, so count that attribute alone: counting the bare value made
  //   `type="password" id="password"` look like three test ids (OpenAI live
  //   run), and missed an app whose ids live on another attribute.
  const attribute = TEST_ID_ATTRIBUTE_RE.exec(specContents)?.[1] ?? 'data-testid';
  for (const m of specContents.matchAll(GET_BY_TESTID_RE)) {
    const id = m[1]!;
    const valueHits = countAttribute(html, attribute, id);
    if (valueHits === 0) {
      // Don't cry wolf on a truncated capture: the element may live in the
      // cut-off tail. Treat as unchecked rather than missing.
      if (truncated) uncheckedCount += 1;
      else problems.push({ expression: m[0], problem: 'missing', count: 0, kind: 'testid' });
    } else if (valueHits > 1) {
      problems.push({ expression: m[0], problem: 'ambiguous', count: valueHits, kind: 'testid' });
    } else {
      okCount += 1;
    }
  }

  // — Role locators. Verify against the accessibility tree when present.
  if (a11yNodes.length > 0) {
    for (const m of specContents.matchAll(GET_BY_ROLE_RE)) {
      const role = m[1]!;
      const name = m[2];
      const roleMatches = a11yNodes.filter((n) => n.role === role);
      if (roleMatches.length === 0) {
        problems.push({ expression: m[0], problem: 'missing', count: 0, kind: 'role' });
      } else if (name !== undefined) {
        const exact = roleMatches.filter((n) => n.name === name);
        if (exact.length > 1) {
          problems.push({
            expression: m[0],
            problem: 'ambiguous',
            count: exact.length,
            kind: 'role',
          });
        } else {
          okCount += 1;
        }
      } else {
        // Role with no name — too coarse to verify uniqueness meaningfully.
        uncheckedCount += 1;
      }
    }
  } else {
    // No a11y tree → can't verify roles. Count them as unchecked.
    for (const _m of specContents.matchAll(GET_BY_ROLE_RE)) uncheckedCount += 1;
  }

  // — Text locators. Count visible-text occurrences in the HTML.
  for (const m of specContents.matchAll(GET_BY_TEXT_RE)) {
    const text = m[1]!;
    const hits = countOccurrences(html, text);
    if (hits === 0) {
      if (truncated) uncheckedCount += 1;
      else problems.push({ expression: m[0], problem: 'missing', count: 0, kind: 'text' });
    } else {
      // Text appearing multiple times is common and getByText is
      // substring+normalized — too noisy to flag as ambiguous. Any
      // presence counts as ok.
      okCount += 1;
    }
  }

  return { okCount, problems, uncheckedCount };
}

/**
 * Render a one-line-per-problem human summary of a verification result,
 * for CLI warnings and audit payloads. Empty array when there are no
 * problems.
 */
export function summarizeLocatorProblems(v: LocatorVerification, pageCount = 1): string[] {
  const where =
    pageCount > 1 ? `on any of the ${pageCount} captured pages` : 'on the captured page';
  return v.problems.map((p) =>
    p.problem === 'missing'
      ? `${p.expression} — matched no element ${where}`
      : `${p.expression} — matched ${p.count} elements (ambiguous; narrow it instead of using .nth/.first)`,
  );
}

/**
 * Verify generated locators against several captured pages (defect 17). A
 * locator is fine if it resolves cleanly on ANY page: a scenario can start on
 * one page and finish on another. It is reported only when it fails on every
 * page, as `ambiguous` if some page has several matches, else `missing`.
 * With one page this is exactly `verifyLocatorsAgainstSnapshot`.
 *
 * @param specContents Generated spec source.
 * @param snapshots Captured pages, in capture order.
 */
export function verifyLocatorsAcrossSnapshots(
  specContents: string,
  snapshots: readonly VerifiableSnapshot[],
): LocatorVerification {
  if (snapshots.length === 0) return { okCount: 0, problems: [], uncheckedCount: 0 };
  const results = snapshots.map((s) => verifyLocatorsAgainstSnapshot(specContents, s));
  if (results.length === 1) return results[0]!;
  const first = results[0]!;
  const total = first.okCount + first.problems.length + first.uncheckedCount;
  const problems: UnverifiedLocator[] = [];
  for (const expression of new Set(first.problems.map((p) => p.expression))) {
    const perPage = results.map((r) => r.problems.filter((p) => p.expression === expression));
    // Resolved on some page: not a problem.
    if (perPage.some((entries) => entries.length === 0)) continue;
    const ambiguous = perPage.flat().find((p) => p.problem === 'ambiguous');
    const count = Math.min(...perPage.map((entries) => entries.length));
    const representative = ambiguous ?? perPage[0]![0]!;
    for (let i = 0; i < count; i++) problems.push(representative);
  }
  const uncheckedCount = first.uncheckedCount;
  return {
    okCount: Math.max(0, total - problems.length - uncheckedCount),
    problems,
    uncheckedCount,
  };
}
