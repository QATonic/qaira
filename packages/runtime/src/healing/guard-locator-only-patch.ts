import ts from 'typescript';

const LOCATOR_METHODS = new Set([
  'and',
  'filter',
  'frameLocator',
  'getByAltText',
  'getByLabel',
  'getByPlaceholder',
  'getByRole',
  'getByTestId',
  'getByText',
  'getByTitle',
  'locator',
  'or',
]);

const EXISTING_POSITIONAL_METHODS = new Set(['first', 'last', 'nth']);

export type LocatorOnlyPatchGuardResult =
  | { status: 'passed'; anchor: string }
  | { status: 'failed'; detail: string };

export type GuardLocatorOnlyPatchOptions = {
  fileName: string;
  contents: string;
  oldLocator: string;
  newLocator: string;
};

function unwrap(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isNonNullExpression(current) ||
    ts.isSatisfiesExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function anchorText(expression: ts.Expression, source: ts.SourceFile): string | null {
  const current = unwrap(expression);
  if (ts.isIdentifier(current)) return current.text;
  if (current.kind === ts.SyntaxKind.ThisKeyword) return 'this';
  if (ts.isPropertyAccessExpression(current) && current.questionDotToken === undefined) {
    const parent = anchorText(current.expression, source);
    return parent === null ? null : `${parent}.${current.name.text}`;
  }
  return null;
}

type ExpressionCheck = { ok: true; anchor: string } | { ok: false; detail: string };

function checkSafeValue(
  expression: ts.Expression,
  source: ts.SourceFile,
  allowExistingPositional: boolean,
): ExpressionCheck | { ok: true; anchor?: undefined } {
  const current = unwrap(expression);
  if (
    ts.isStringLiteralLike(current) ||
    ts.isNumericLiteral(current) ||
    ts.isRegularExpressionLiteral(current) ||
    current.kind === ts.SyntaxKind.TrueKeyword ||
    current.kind === ts.SyntaxKind.FalseKeyword ||
    current.kind === ts.SyntaxKind.NullKeyword
  ) {
    return { ok: true };
  }
  if (ts.isIdentifier(current) || current.kind === ts.SyntaxKind.ThisKeyword) {
    return { ok: true };
  }
  if (ts.isPropertyAccessExpression(current) && current.questionDotToken === undefined) {
    return anchorText(current, source) === null
      ? { ok: false, detail: 'locator options may use only read-only property paths' }
      : { ok: true };
  }
  if (ts.isPrefixUnaryExpression(current)) {
    if (
      current.operator === ts.SyntaxKind.PlusPlusToken ||
      current.operator === ts.SyntaxKind.MinusMinusToken
    ) {
      return { ok: false, detail: 'locator options cannot contain update expressions' };
    }
    return checkSafeValue(current.operand, source, allowExistingPositional);
  }
  if (ts.isArrayLiteralExpression(current)) {
    let nestedAnchor: string | undefined;
    for (const element of current.elements) {
      if (ts.isSpreadElement(element)) {
        return { ok: false, detail: 'locator options cannot contain spread expressions' };
      }
      const result = checkSafeValue(element, source, allowExistingPositional);
      if (!result.ok) return result;
      if (result.anchor !== undefined) {
        if (nestedAnchor !== undefined && nestedAnchor !== result.anchor) {
          return { ok: false, detail: 'locator options cannot mix page-object roots' };
        }
        nestedAnchor = result.anchor;
      }
    }
    return nestedAnchor === undefined ? { ok: true } : { ok: true, anchor: nestedAnchor };
  }
  if (ts.isObjectLiteralExpression(current)) {
    let nestedAnchor: string | undefined;
    for (const property of current.properties) {
      if (ts.isShorthandPropertyAssignment(property)) continue;
      if (!ts.isPropertyAssignment(property) || ts.isComputedPropertyName(property.name)) {
        return { ok: false, detail: 'locator options must be plain data properties' };
      }
      const result = checkSafeValue(property.initializer, source, allowExistingPositional);
      if (!result.ok) return result;
      if (result.anchor !== undefined) {
        if (nestedAnchor !== undefined && nestedAnchor !== result.anchor) {
          return { ok: false, detail: 'locator options cannot mix page-object roots' };
        }
        nestedAnchor = result.anchor;
      }
    }
    return nestedAnchor === undefined ? { ok: true } : { ok: true, anchor: nestedAnchor };
  }
  if (ts.isCallExpression(current)) {
    return checkLocatorCall(current, source, allowExistingPositional);
  }
  return {
    ok: false,
    detail: `locator options cannot contain ${ts.SyntaxKind[current.kind] ?? 'this expression'}`,
  };
}

function checkLocatorCall(
  expression: ts.CallExpression,
  source: ts.SourceFile,
  allowExistingPositional: boolean,
): ExpressionCheck {
  if (
    expression.questionDotToken !== undefined ||
    !ts.isPropertyAccessExpression(expression.expression) ||
    expression.expression.questionDotToken !== undefined
  ) {
    return { ok: false, detail: 'locator calls must use direct property access' };
  }
  const method = expression.expression.name.text;
  if (!LOCATOR_METHODS.has(method)) {
    if (EXISTING_POSITIONAL_METHODS.has(method) && !allowExistingPositional) {
      return {
        ok: false,
        detail: `positional locator .${method}() requires explicit review and cannot be applied automatically`,
      };
    }
    if (!allowExistingPositional || !EXISTING_POSITIONAL_METHODS.has(method)) {
      return { ok: false, detail: `.${method}() is not a locator-building operation` };
    }
  }
  const receiver = unwrap(expression.expression.expression);
  let anchor: string | null;
  if (ts.isCallExpression(receiver)) {
    const nested = checkLocatorCall(receiver, source, allowExistingPositional);
    if (!nested.ok) return nested;
    anchor = nested.anchor;
  } else {
    anchor = anchorText(receiver, source);
  }
  if (anchor === null) {
    return { ok: false, detail: 'locator must be rooted in a stable page or page-object path' };
  }
  for (const argument of expression.arguments) {
    if (ts.isSpreadElement(argument)) {
      return { ok: false, detail: 'locator calls cannot contain spread arguments' };
    }
    const result = checkSafeValue(argument, source, allowExistingPositional);
    if (!result.ok) return result;
    if (result.anchor !== undefined && result.anchor !== anchor) {
      return {
        ok: false,
        detail: `nested locator root changed from ${anchor} to ${result.anchor}`,
      };
    }
  }
  return { ok: true, anchor };
}

function parseStandaloneLocator(
  expression: string,
): { ok: true; source: ts.SourceFile; locator: ts.CallExpression } | { ok: false; detail: string } {
  const source = ts.createSourceFile(
    'qaira-locator.ts',
    `const __qairaLocator = (${expression});`,
    ts.ScriptTarget.ES2022,
    true,
    ts.ScriptKind.TS,
  );
  const diagnostics = (source as unknown as { parseDiagnostics?: ts.Diagnostic[] })
    .parseDiagnostics;
  if ((diagnostics?.length ?? 0) > 0) {
    return { ok: false, detail: 'proposed locator is not a single valid TypeScript expression' };
  }
  const statement = source.statements[0];
  const declaration =
    statement && ts.isVariableStatement(statement)
      ? statement.declarationList.declarations[0]
      : undefined;
  const initializer = declaration?.initializer ? unwrap(declaration.initializer) : undefined;
  if (!initializer || !ts.isCallExpression(initializer)) {
    return { ok: false, detail: 'proposed locator must be one locator call expression' };
  }
  return { ok: true, source, locator: initializer };
}

/** Enforce that a substring patch changes only one side-effect-free locator AST node. */
export function guardLocatorOnlyPatch(
  opts: GuardLocatorOnlyPatchOptions,
): LocatorOnlyPatchGuardResult {
  const source = ts.createSourceFile(
    opts.fileName,
    opts.contents,
    ts.ScriptTarget.ES2022,
    true,
    ts.ScriptKind.TS,
  );
  const diagnostics = (source as unknown as { parseDiagnostics?: ts.Diagnostic[] })
    .parseDiagnostics;
  if ((diagnostics?.length ?? 0) > 0) {
    return { status: 'failed', detail: 'source file must parse before locator-only healing' };
  }
  const start = opts.contents.indexOf(opts.oldLocator);
  const end = start + opts.oldLocator.length;
  let oldNode: ts.CallExpression | undefined;
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.getStart(source) === start && node.end === end) {
      oldNode = node;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (!oldNode) {
    return {
      status: 'failed',
      detail: 'old locator text is not exactly one locator call AST node',
    };
  }
  const oldCheck = checkLocatorCall(oldNode, source, true);
  if (!oldCheck.ok) return { status: 'failed', detail: `old locator: ${oldCheck.detail}` };

  const parsedNew = parseStandaloneLocator(opts.newLocator);
  if (!parsedNew.ok) return { status: 'failed', detail: parsedNew.detail };
  const newCheck = checkLocatorCall(parsedNew.locator, parsedNew.source, false);
  if (!newCheck.ok) return { status: 'failed', detail: newCheck.detail };
  if (newCheck.anchor !== oldCheck.anchor) {
    return {
      status: 'failed',
      detail: `locator root changed from ${oldCheck.anchor} to ${newCheck.anchor}`,
    };
  }
  return { status: 'passed', anchor: oldCheck.anchor };
}
