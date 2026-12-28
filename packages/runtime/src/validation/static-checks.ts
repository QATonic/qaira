import path from 'node:path';
import type ts from 'typescript';
import type { GeneratedTestDiagnostic } from './types.js';

type Typescript = typeof ts;

/** Titles that claim labels exist or are associated with their controls. */
const LABEL_CLAIM = /\b(labels?|label(?:l)?ed|associated|association)\b/iu;
/** Selectors that reach a real label: a <label> element, `[for=…]`, or an aria-label* attribute. */
const LABEL_SELECTOR = /(^|[\s,>+~(])label\b|\[for=|aria-label/iu;
/** Attributes that associate a control with its label. */
const ASSOCIATION_ATTRIBUTES = new Set(['for', 'aria-label', 'aria-labelledby']);
/** Titles that claim a state or outcome visibility alone cannot prove. */
const STATE_CLAIM =
  /\b(redirect(?:s|ed)?|navigat(?:es|ed|ion)|url|greet(?:s|ing)?|disabled|enabled|checked|selected|value|count|sorted)\b/iu;
/** Matchers that only prove an element is present or shown. */
const VISIBILITY_MATCHERS = new Set(['toBeVisible', 'toBeAttached', 'toBeInViewport']);

function finding(
  source: ts.SourceFile,
  cwd: string,
  node: ts.Node,
  code: string,
  message: string,
  severity: 'error' | 'warning' = 'error',
): GeneratedTestDiagnostic {
  const location = source.getLineAndCharacterOfPosition(node.getStart(source));
  return {
    code: `qaira.validation.${code}`,
    severity,
    message,
    file: path.relative(cwd, source.fileName).replaceAll('\\', '/'),
    line: location.line + 1,
    column: location.character + 1,
  };
}

/**
 * Project modules generated code may import beyond `@playwright/test` and its own batch.
 * Paths are absolute with forward slashes.
 */
export type ImportScope = {
  /** The fixtures module (`testing.fixtures`); its `test`/`expect` count as Playwright's. */
  fixtures?: string;
  /** Helper modules (`testing.helpers`). */
  helpers?: readonly string[];
  /** Resolve a non-relative specifier through the project's tsconfig `paths`. */
  resolveAlias?: (specifier: string, fromFile: string) => string | undefined;
};

/** The files an import specifier can name: relative candidates or a tsconfig alias target. */
function importTargets(fromFile: string, specifier: string, scope: ImportScope): string[] {
  const alias = scope.resolveAlias?.(specifier, fromFile);
  return [...relativeCandidates(fromFile, specifier), ...(alias !== undefined ? [alias] : [])];
}

/** The files a relative import specifier can name, absolute with forward slashes. */
function relativeCandidates(fromFile: string, specifier: string): string[] {
  if (!specifier.startsWith('./') && !specifier.startsWith('../')) return [];
  if (specifier.includes('\\')) return [];
  const resolved = path.resolve(path.dirname(fromFile), specifier).replaceAll('\\', '/');
  const candidates = [resolved, `${resolved}.ts`, `${resolved}/index.ts`];
  if (resolved.endsWith('.js')) candidates.push(`${resolved.slice(0, -3)}.ts`);
  return candidates;
}

/** Check imports and compiler escape hatches before any dependency graph is read. */
export function checkGeneratedImports(
  api: Typescript,
  source: ts.SourceFile,
  cwd: string,
  sources: ReadonlyMap<string, ts.SourceFile>,
  scope: ImportScope = {},
): GeneratedTestDiagnostic[] {
  const diagnostics: GeneratedTestDiagnostic[] = [];
  const add = (node: ts.Node, code: string, message: string): void => {
    diagnostics.push(finding(source, cwd, node, code, message));
  };
  const project = new Set([
    ...(scope.fixtures !== undefined ? [scope.fixtures] : []),
    ...(scope.helpers ?? []),
  ]);
  const supported = (specifier: string): boolean => {
    if (specifier === '@playwright/test') return true;
    return importTargets(source.fileName, specifier, scope).some(
      (candidate) => sources.has(candidate) || project.has(candidate),
    );
  };
  const visit = (node: ts.Node): void => {
    if (api.isImportDeclaration(node) || api.isExportDeclaration(node)) {
      const specifier = node.moduleSpecifier;
      if (specifier && (!api.isStringLiteral(specifier) || !supported(specifier.text))) {
        add(
          node,
          'unsupported_import',
          project.size === 0
            ? 'Only @playwright/test and files in this generated batch may be imported.'
            : 'Only @playwright/test, the configured project modules (testing.fixtures, ' +
                'testing.helpers) and files in this generated batch may be imported.',
        );
      }
    }
    if (
      api.isImportEqualsDeclaration(node) ||
      api.isImportTypeNode(node) ||
      (api.isCallExpression(node) &&
        (node.expression.kind === api.SyntaxKind.ImportKeyword ||
          (api.isIdentifier(node.expression) && node.expression.text === 'require')))
    ) {
      add(
        node,
        'unsupported_import',
        'Dynamic imports, import types and require are outside the v1 profile.',
      );
    }
    if (api.isModuleDeclaration(node)) {
      add(
        node,
        'type_override',
        'Generated declarations cannot replace dependency or global types.',
      );
    }
    api.forEachChild(node, visit);
  };
  visit(source);
  if (
    source.referencedFiles.length > 0 ||
    source.typeReferenceDirectives.length > 0 ||
    source.libReferenceDirectives.length > 0 ||
    source.hasNoDefaultLib
  ) {
    add(source, 'type_override', 'Triple-slash compiler references are outside the v1 profile.');
  }
  const scanner = api.createScanner(
    api.ScriptTarget.ES2022,
    false,
    api.LanguageVariant.Standard,
    source.text,
  );
  for (
    let token = scanner.scan();
    token !== api.SyntaxKind.EndOfFileToken;
    token = scanner.scan()
  ) {
    if (
      (token === api.SyntaxKind.SingleLineCommentTrivia ||
        token === api.SyntaxKind.MultiLineCommentTrivia) &&
      /@ts-(?:nocheck|ignore|expect-error)\b/u.test(scanner.getTokenText())
    ) {
      add(source, 'type_suppression', 'Generated tests cannot suppress TypeScript diagnostics.');
      break;
    }
  }
  return diagnostics;
}

/** Initial AST policies: findings are deterministic, not proof of runtime correctness. */
export function checkGeneratedTestQuality(
  api: Typescript,
  source: ts.SourceFile,
  checker: ts.TypeChecker,
  isSpec: boolean,
  cwd: string,
  scope: ImportScope = {},
): GeneratedTestDiagnostic[] {
  const diagnostics: GeneratedTestDiagnostic[] = [];
  const symbols = { test: new Set<ts.Symbol>(), expect: new Set<ts.Symbol>() };
  // `test`/`expect` come from Playwright or from the project's fixtures module,
  // whose `test` is Playwright's extended with project fixtures.
  const playwrightSource = (specifier: string): boolean =>
    specifier === '@playwright/test' ||
    (scope.fixtures !== undefined &&
      importTargets(source.fileName, specifier, scope).some(
        (candidate) => candidate === scope.fixtures,
      ));
  for (const statement of source.statements) {
    if (
      !api.isImportDeclaration(statement) ||
      !api.isStringLiteral(statement.moduleSpecifier) ||
      !playwrightSource(statement.moduleSpecifier.text)
    )
      continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !api.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      const name = (element.propertyName ?? element.name).text;
      const symbol = checker.getSymbolAtLocation(element.name);
      if ((name === 'test' || name === 'expect') && symbol) symbols[name].add(symbol);
    }
  }
  const isImported = (node: ts.Node, name: 'test' | 'expect'): boolean => {
    const symbol = checker.getSymbolAtLocation(node);
    return api.isIdentifier(node) && symbol !== undefined && symbols[name].has(symbol);
  };
  const add = (
    node: ts.Node,
    code: string,
    message: string,
    severity: 'error' | 'warning' = 'error',
  ): void => {
    diagnostics.push(finding(source, cwd, node, code, message, severity));
  };
  const hasThrow = (node: ts.Node): boolean => {
    if (api.isThrowStatement(node)) return true;
    if (api.isFunctionLike(node)) return false;
    return api.forEachChild(node, hasThrow) === true;
  };
  const assertion = (node: ts.CallExpression): ts.CallExpression | undefined => {
    let target = node.expression;
    if (!api.isPropertyAccessExpression(target)) return undefined;
    let receiver: ts.Expression = target.expression;
    while (api.isPropertyAccessExpression(receiver)) receiver = receiver.expression;
    if (!api.isCallExpression(receiver)) return undefined;
    target = receiver.expression;
    if (isImported(target, 'expect')) return receiver;
    if (
      api.isPropertyAccessExpression(target) &&
      ['soft', 'poll'].includes(target.name.text) &&
      isImported(target.expression, 'expect')
    )
      return receiver;
    return undefined;
  };
  // `test.step(title, body)` runs its body inline, so its assertions are the test's own.
  const stepBody = (node: ts.Node): ts.ConciseBody | undefined => {
    if (
      !api.isCallExpression(node) ||
      !api.isPropertyAccessExpression(node.expression) ||
      node.expression.name.text !== 'step' ||
      !isImported(node.expression.expression, 'test')
    ) {
      return undefined;
    }
    const body = node.arguments[1];
    return body !== undefined && (api.isArrowFunction(body) || api.isFunctionExpression(body))
      ? body.body
      : undefined;
  };
  const countAssertions = (node: ts.Node): number => {
    if (api.isFunctionLike(node)) return 0;
    let count = 0;
    const step = stepBody(node);
    if (step !== undefined) count += countAssertions(step);
    if (api.isCallExpression(node)) {
      const expectation = assertion(node);
      if (expectation) {
        count += 1;
        const actual = expectation.arguments[0];
        if (
          actual &&
          (api.isLiteralExpression(actual) ||
            [
              api.SyntaxKind.TrueKeyword,
              api.SyntaxKind.FalseKeyword,
              api.SyntaxKind.NullKeyword,
            ].includes(actual.kind))
        ) {
          add(node, 'constant_assertion', 'Assert observed behavior, not a literal constant.');
        } else if (
          api.isPropertyAccessExpression(node.expression) &&
          ['toBeTruthy', 'toBeFalsy', 'toBeDefined'].includes(node.expression.name.text)
        ) {
          add(
            node,
            'weak_assertion',
            'Prefer a specific value, state or contract assertion.',
            'warning',
          );
        }
      }
    }
    api.forEachChild(node, (child) => {
      count += countAssertions(child);
    });
    return count;
  };
  // Whether running `node` to completion always runs at least one assertion. Conservative in
  // the test's favour only where the path is certain: a branch, loop, catch, short-circuit or
  // callback (other than test.step) may not run, and an early `return` skips what follows.
  const returns = (node: ts.Node): boolean => {
    if (api.isFunctionLike(node)) return false;
    if (api.isReturnStatement(node)) return true;
    return api.forEachChild(node, returns) === true;
  };
  const assertsExpression = (node: ts.Node): boolean => {
    if (api.isFunctionLike(node)) return false;
    const step = stepBody(node);
    if (step !== undefined && assertsBody(step)) return true;
    if (api.isCallExpression(node) && assertion(node) !== undefined) return true;
    if (api.isConditionalExpression(node)) {
      return (
        assertsExpression(node.condition) ||
        (assertsExpression(node.whenTrue) && assertsExpression(node.whenFalse))
      );
    }
    if (
      api.isBinaryExpression(node) &&
      [
        api.SyntaxKind.AmpersandAmpersandToken,
        api.SyntaxKind.BarBarToken,
        api.SyntaxKind.QuestionQuestionToken,
        api.SyntaxKind.AmpersandAmpersandEqualsToken,
        api.SyntaxKind.BarBarEqualsToken,
        api.SyntaxKind.QuestionQuestionEqualsToken,
      ].includes(node.operatorToken.kind)
    ) {
      return assertsExpression(node.left);
    }
    return api.forEachChild(node, (child) => assertsExpression(child) || undefined) === true;
  };
  const assertsStatement = (node: ts.Statement): boolean => {
    if (api.isBlock(node)) {
      for (const statement of node.statements) {
        if (assertsStatement(statement)) return true;
        // An early return, or an unconditional throw, skips what follows.
        if (returns(statement) || api.isThrowStatement(statement)) return false;
      }
      return false;
    }
    if (api.isIfStatement(node)) {
      return (
        assertsExpression(node.expression) ||
        (assertsStatement(node.thenStatement) &&
          node.elseStatement !== undefined &&
          assertsStatement(node.elseStatement))
      );
    }
    if (api.isTryStatement(node)) {
      return (
        assertsStatement(node.tryBlock) ||
        (node.finallyBlock !== undefined && assertsStatement(node.finallyBlock))
      );
    }
    if (api.isDoStatement(node)) return assertsStatement(node.statement);
    if (api.isForOfStatement(node)) {
      // A literal, non-empty list always runs the body at least once.
      const list = node.expression;
      return (
        assertsExpression(list) ||
        (api.isArrayLiteralExpression(list) &&
          list.elements.length > 0 &&
          assertsStatement(node.statement))
      );
    }
    if (api.isForStatement(node)) {
      return (
        (node.initializer !== undefined && assertsExpression(node.initializer)) ||
        (node.condition !== undefined && assertsExpression(node.condition))
      );
    }
    if (api.isWhileStatement(node) || api.isForInStatement(node)) {
      return assertsExpression(node.expression);
    }
    if (api.isSwitchStatement(node)) return assertsExpression(node.expression);
    if (api.isLabeledStatement(node)) return assertsStatement(node.statement);
    if (
      api.isExpressionStatement(node) ||
      api.isVariableStatement(node) ||
      api.isReturnStatement(node) ||
      api.isThrowStatement(node)
    ) {
      return assertsExpression(node);
    }
    return false;
  };
  // The declared blocker convention: the body's first statement is
  // `throw new Error('BLOCKED: <what is missing>')`. Returns the reason.
  const blockedReason = (body: ts.ConciseBody): string | undefined => {
    const first = api.isBlock(body) ? body.statements[0] : undefined;
    if (first === undefined || !api.isThrowStatement(first)) return undefined;
    const thrown = first.expression;
    if (
      (!api.isNewExpression(thrown) && !api.isCallExpression(thrown)) ||
      !api.isIdentifier(thrown.expression) ||
      thrown.expression.text !== 'Error'
    ) {
      return undefined;
    }
    const message = thrown.arguments?.[0];
    if (message === undefined || !api.isStringLiteralLike(message)) return undefined;
    const match = /^BLOCKED:\s*(.+)$/su.exec(message.text);
    return match?.[1]?.trim();
  };
  const assertsBody = (body: ts.ConciseBody): boolean =>
    api.isBlock(body) ? assertsStatement(body) : assertsExpression(body);
  // Defect 15: flag tests whose title claims something their assertions don't
  // check. Deliberately narrow and advisory (a warning in the review notes):
  // label/association claims, and state claims backed only by visibility.
  const checkClaims = (registration: ts.Node, title: string, body: ts.Node): void => {
    let association = false;
    const matchers: string[] = [];
    const scan = (node: ts.Node): void => {
      if (api.isCallExpression(node) && api.isPropertyAccessExpression(node.expression)) {
        const name = node.expression.name.text;
        const first = node.arguments[0];
        const text = first !== undefined && api.isStringLiteralLike(first) ? first.text : undefined;
        if (name === 'getByLabel') association = true;
        if (name === 'locator' && text !== undefined && LABEL_SELECTOR.test(text)) {
          association = true;
        }
        if (
          (name === 'toHaveAttribute' || name === 'getAttribute') &&
          text !== undefined &&
          ASSOCIATION_ATTRIBUTES.has(text)
        ) {
          association = true;
        }
        if (assertion(node) !== undefined) matchers.push(name);
      }
      api.forEachChild(node, scan);
    };
    scan(body);
    if (LABEL_CLAIM.test(title) && !association) {
      add(
        registration,
        'claim_unchecked',
        'The title claims labels are present or associated, but no assertion checks a real ' +
          'association: getByRole({ name }) and toHaveAccessibleName also accept a placeholder ' +
          'or text as the name. Assert with getByLabel, a <label for> locator, or the ' +
          'aria-labelledby / aria-label attribute, and let the test fail if the page lacks them.',
        'warning',
      );
      return;
    }
    const claimed = STATE_CLAIM.exec(title)?.[0];
    if (
      claimed !== undefined &&
      matchers.length > 0 &&
      matchers.every((m) => VISIBILITY_MATCHERS.has(m))
    ) {
      add(
        registration,
        'claim_unchecked',
        `The title claims "${claimed}", but the assertions only check visibility. Assert the ` +
          'state itself (e.g. toHaveURL, toHaveText, toBeDisabled, toHaveValue, toBeChecked, ' +
          'toHaveCount).',
        'warning',
      );
    }
  };
  // A promise-valued statement that is not awaited: the test can finish (and
  // pass) before the action or async matcher settles, and its failure is lost.
  // Type-based, so it covers page/locator calls, async matchers, test.step,
  // helpers and `items.map(async …)` alike; strict compilation does not catch it.
  const thenable = (type: ts.Type, at: ts.Node): boolean => {
    if (type.isUnion()) return type.types.some((member) => thenable(member, at));
    const then = checker.getPropertyOfType(type, 'then');
    return (
      then !== undefined &&
      checker.getTypeOfSymbolAtLocation(then, at).getCallSignatures().length > 0
    );
  };
  const floating = (expression: ts.Expression): boolean => {
    let inner = expression;
    while (api.isParenthesizedExpression(inner)) inner = inner.expression;
    if (api.isAwaitExpression(inner)) return false;
    // Stored for later (`const p = …` is a declaration; `p = …` is an assignment).
    if (api.isBinaryExpression(inner) && inner.operatorToken.kind === api.SyntaxKind.EqualsToken) {
      return false;
    }
    const type = checker.getTypeAtLocation(inner);
    if (thenable(type, inner)) return true;
    if (checker.isArrayType(type) || checker.isTupleType(type)) {
      return checker
        .getTypeArguments(type as ts.TypeReference)
        .some((element) => thenable(element, inner));
    }
    return false;
  };
  let testCount = 0;
  const visit = (node: ts.Node): void => {
    if (api.isExpressionStatement(node) && floating(node.expression)) {
      add(
        node,
        'unawaited_promise',
        'Await this call: without `await` the test can end before it settles, and a failure ' +
          'is lost. Use `await Promise.all(…)` for several at once.',
      );
    }
    if (api.isCallExpression(node)) {
      const expression = node.expression;
      const property = api.isPropertyAccessExpression(expression)
        ? expression.name.text
        : undefined;
      const registration =
        isImported(expression, 'test') ||
        (api.isPropertyAccessExpression(expression) &&
          isImported(expression.expression, 'test') &&
          ['only', 'skip', 'fixme', 'fail'].includes(property ?? ''));
      let root = expression;
      const modifiers: string[] = [];
      while (api.isPropertyAccessExpression(root)) {
        modifiers.push(root.name.text);
        root = root.expression;
      }
      if (
        isImported(root, 'test') &&
        modifiers.some((name) => ['only', 'skip', 'fixme', 'fail'].includes(name))
      ) {
        add(
          node,
          'disabled_test',
          'Generated tests cannot be focused, skipped or marked as expected failures.',
        );
      }
      if (
        registration &&
        node.arguments.length >= 2 &&
        api.isStringLiteralLike(node.arguments[0]!)
      ) {
        testCount += 1;
        const callback = node.arguments.at(-1)!;
        const blocker =
          api.isArrowFunction(callback) || api.isFunctionExpression(callback)
            ? blockedReason(callback.body)
            : undefined;
        if (!api.isArrowFunction(callback) && !api.isFunctionExpression(callback)) {
          add(node, 'uninspectable_test', 'The v1 profile requires inline test callbacks.');
        } else if (blocker !== undefined) {
          // A declared coverage gap: reported for review and as `blocked` when
          // run, never counted as checked behaviour or as an app failure.
          add(
            node,
            'blocked_scenario',
            `This test is blocked and checks nothing yet: ${blocker}`,
            'warning',
          );
        } else if (countAssertions(callback.body) === 0) {
          add(
            node,
            'missing_assertion',
            'Each generated test needs an inspectable Playwright expect matcher.',
          );
        } else if (!assertsBody(callback.body)) {
          add(
            node,
            'conditional_assertion',
            'Every assertion in this test runs only on some paths (inside a condition, loop, ' +
              'catch or callback, or after an early return), so the test can pass without ' +
              'checking anything. Make at least one assertion unconditional.',
          );
        } else {
          checkClaims(node, (node.arguments[0] as ts.StringLiteralLike).text, callback.body);
        }
      } else if (registration) {
        add(
          node,
          'uninspectable_test',
          'The v1 profile requires literal test titles and inline callbacks.',
        );
      }
      if (
        property === 'waitForTimeout' ||
        (api.isIdentifier(expression) && expression.text === 'setTimeout')
      ) {
        add(node, 'arbitrary_wait', 'Wait for an observable condition instead of a fixed delay.');
      }
      if (['first', 'last', 'nth'].includes(property ?? '')) {
        add(
          node,
          'positional_locator',
          'A positional locator may hide ambiguity; verify its intended target.',
          'warning',
        );
      }
      if (
        api.isPropertyAccessExpression(expression) &&
        api.isIdentifier(expression.expression) &&
        ((expression.expression.text === 'Math' && property === 'random') ||
          (expression.expression.text === 'Date' && property === 'now'))
      ) {
        add(
          node,
          'uncontrolled_data',
          'Use explicit, reproducible test data where possible.',
          'warning',
        );
      }
      if (property === 'catch') {
        const callback = node.arguments[0];
        if (
          callback &&
          (api.isArrowFunction(callback) || api.isFunctionExpression(callback)) &&
          !hasThrow(callback.body)
        ) {
          add(node, 'ignored_error', 'Do not swallow a rejected operation in a generated test.');
        }
      }
    }
    if (api.isCatchClause(node) && !hasThrow(node.block)) {
      add(node, 'ignored_error', 'A catch block must not silently turn failure into success.');
    }
    api.forEachChild(node, visit);
  };
  visit(source);
  if (isSpec && testCount === 0)
    add(
      source,
      'missing_test',
      'A spec must register at least one directly inspectable Playwright test.',
    );
  return diagnostics;
}
