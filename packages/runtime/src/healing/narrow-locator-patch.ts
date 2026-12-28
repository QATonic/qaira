import ts from 'typescript';

// Methods that build or narrow a locator. A call whose method is one of these
// is the locator; anything around it (`this.submit = …`, `await ….click()`) is
// statement text the patch must not touch.
const LOCATOR_CALL_METHODS = new Set([
  'and',
  'filter',
  'first',
  'frameLocator',
  'getByAltText',
  'getByLabel',
  'getByPlaceholder',
  'getByRole',
  'getByTestId',
  'getByText',
  'getByTitle',
  'last',
  'locator',
  'nth',
  'or',
]);

export type LocatorPatch = { oldLocator: string; newLocator: string };

type Span = { start: number; end: number };

/**
 * Parse `text` as an expression, statements, or class members (a page-object
 * field such as `readonly submit = this.page.getByTestId('x')`), and return the
 * span of the outermost locator call in it, or null when there is none.
 */
function outermostLocatorCall(text: string): Span | null {
  const wrappers: Array<[string, string]> = [
    ['const __qaira = (', ');'],
    ['', ''],
    ['class __Qaira {\n', '\n}'],
  ];
  for (const [before, after] of wrappers) {
    const source = ts.createSourceFile(
      'qaira-patch.ts',
      `${before}${text}${after}`,
      ts.ScriptTarget.ES2022,
      true,
      ts.ScriptKind.TS,
    );
    const diagnostics = (source as unknown as { parseDiagnostics?: ts.Diagnostic[] })
      .parseDiagnostics;
    if ((diagnostics?.length ?? 0) > 0) continue;
    let found: Span | null = null;
    const visit = (node: ts.Node): void => {
      if (found !== null) return;
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        LOCATOR_CALL_METHODS.has(node.expression.name.text)
      ) {
        found = { start: node.getStart(source) - before.length, end: node.end - before.length };
        return;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
  }
  return null;
}

const squash = (text: string): string => text.replace(/\s+/gu, ' ').trim();

/**
 * Narrow a heal proposal to the locator calls themselves. Models often return
 * the whole page-object assignment (`this.submit = this.page.getByTestId('a')`)
 * as `oldLocator`; the locator-only guard then rejects it because the text is
 * not one locator call (live finding Q2). When both sides wrap their locator in
 * the same surrounding text, the patch is the locator swap alone.
 *
 * Returns the patch unchanged when it is already a bare locator, when either
 * side has no locator call, or when the surrounding text differs (that is a
 * statement change, which the guard must still reject).
 */
export function narrowLocatorPatch(patch: LocatorPatch): LocatorPatch {
  const oldSpan = outermostLocatorCall(patch.oldLocator);
  const newSpan = outermostLocatorCall(patch.newLocator);
  if (oldSpan === null || newSpan === null) return patch;
  const oldPrefix = patch.oldLocator.slice(0, oldSpan.start);
  const oldSuffix = patch.oldLocator.slice(oldSpan.end);
  const newPrefix = patch.newLocator.slice(0, newSpan.start);
  const newSuffix = patch.newLocator.slice(newSpan.end);
  if (squash(oldPrefix + oldSuffix) === '' && squash(newPrefix + newSuffix) === '') return patch;
  if (squash(oldPrefix) !== squash(newPrefix) || squash(oldSuffix) !== squash(newSuffix)) {
    return patch;
  }
  return {
    oldLocator: patch.oldLocator.slice(oldSpan.start, oldSpan.end),
    newLocator: patch.newLocator.slice(newSpan.start, newSpan.end),
  };
}
