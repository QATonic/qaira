import type { UnverifiedLocator } from '@qaira/shared';

/** Titles of the tests whose body uses `expression`, in spec order, without repeats. */
export function testTitlesUsing(specText: string, expression: string): string[] {
  const titles: string[] = [];
  const tests = [...specText.matchAll(/\btest\(\s*(['"`])(.+?)\1/gu)];
  for (let i = 0; i < tests.length; i++) {
    const start = tests[i]!.index;
    const end = i + 1 < tests.length ? tests[i + 1]!.index : specText.length;
    const title = tests[i]![2]!;
    if (specText.slice(start, end).includes(expression) && !titles.includes(title)) {
      titles.push(title);
    }
  }
  return titles;
}

/**
 * One warning line per distinct ungrounded locator, naming every test that
 * uses it. A locator used in several tests used to be listed once per use,
 * each time under the first test's title (OpenAI live run).
 *
 * @param specText The generated spec source.
 * @param problems Verification problems (one per locator occurrence).
 * @param summary `summarizeLocatorProblems` lines, parallel to `problems`.
 */
export function groundingWarningLines(
  specText: string,
  problems: readonly UnverifiedLocator[],
  summary: readonly string[],
): string[] {
  const seen = new Set<string>();
  const lines: string[] = [];
  problems.forEach((p, i) => {
    if (seen.has(p.expression)) return;
    seen.add(p.expression);
    const titles = testTitlesUsing(specText, p.expression);
    lines.push(`  • ${titles.length > 0 ? `${titles.join(', ')}: ` : ''}${summary[i]}`);
  });
  return lines;
}
