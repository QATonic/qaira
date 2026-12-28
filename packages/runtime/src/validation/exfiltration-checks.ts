import path from 'node:path';
import type ts from 'typescript';

import type { GeneratedTestDiagnostic } from './types.js';

type Typescript = typeof ts;

/**
 * Globals a Playwright test never needs and that would let generated code reach the network or
 * the host without going through Playwright: raw `fetch`/sockets, code evaluation, and the
 * global object (which reaches everything else).
 */
const BANNED_GLOBALS = new Set([
  'fetch',
  'XMLHttpRequest',
  'WebSocket',
  'EventSource',
  'globalThis',
  'eval',
  'Function',
  'importScripts',
]);

/** Browser-side objects through which the same globals are reached (`window.fetch`). */
const GLOBAL_OBJECTS = new Set(['window', 'self', 'globalThis', 'top', 'parent', 'frames']);

/** Members that send data out of a page on their own. */
const BANNED_MEMBERS = new Set(['sendBeacon']);

/** Playwright calls whose first argument is where traffic goes. */
const NETWORK_METHODS = new Set([
  'goto',
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'head',
  'fetch',
  'newContext',
]);

const ABSOLUTE_URL = /^\s*(https?|wss?):\/\//iu;

function locate(
  source: ts.SourceFile,
  cwd: string,
  node: ts.Node,
  code: string,
  message: string,
): GeneratedTestDiagnostic {
  const location = source.getLineAndCharacterOfPosition(node.getStart(source));
  return {
    code: `qaira.validation.${code}`,
    severity: 'error',
    message,
    file: path.relative(cwd, source.fileName).replaceAll('\\', '/'),
    line: location.line + 1,
    column: location.character + 1,
  };
}

/** The literal text a URL argument starts with, when it is knowable without running code. */
function literalPrefix(api: Typescript, node: ts.Expression): string | undefined {
  if (api.isStringLiteralLike(node)) return node.text;
  if (api.isTemplateExpression(node)) return node.head.text;
  if (api.isBinaryExpression(node) && node.operatorToken.kind === api.SyntaxKind.PlusToken) {
    return literalPrefix(api, node.left);
  }
  if (api.isParenthesizedExpression(node)) return literalPrefix(api, node.expression);
  return undefined;
}

/** True when `node` is the name being declared or a member name, not a reference. */
function isNameOnly(api: Typescript, node: ts.Identifier): boolean {
  const parent = node.parent;
  if (parent === undefined) return false;
  if (api.isPropertyAccessExpression(parent) && parent.name === node) return true;
  if (
    (api.isPropertyAssignment(parent) ||
      api.isMethodDeclaration(parent) ||
      api.isPropertyDeclaration(parent) ||
      api.isPropertySignature(parent) ||
      api.isBindingElement(parent)) &&
    parent.name === node
  ) {
    return true;
  }
  return false;
}

/** `process.env.NAME` or `process.env['NAME']`: one named variable, read. */
function isNamedEnvRead(api: Typescript, node: ts.Identifier): boolean {
  const env = node.parent;
  if (env === undefined || !api.isPropertyAccessExpression(env) || env.expression !== node) {
    return false;
  }
  if (env.name.text !== 'env') return false;
  const read = env.parent;
  if (read === undefined) return false;
  if (api.isPropertyAccessExpression(read) && read.expression === env) return true;
  return (
    api.isElementAccessExpression(read) &&
    read.expression === env &&
    api.isStringLiteralLike(read.argumentExpression)
  );
}

/**
 * Refuse the ways generated code could send data off the machine or run host code outside
 * Playwright. Generated tests run as real Node code with the user's environment (minus the
 * credentials `capturedChildEnv` withholds), and their text can be steered by the pages they
 * were written from, so a test must reach the network only through Playwright, only at the
 * app (relative URLs resolved against `baseURL`), and read the environment one named variable
 * at a time.
 *
 * This is a deny-check on syntax, not a sandbox: a determined obfuscation (string-built member
 * names, a helper module) can still get past it. It closes the direct routes a model or an
 * injected instruction would produce.
 */
export function checkGeneratedExfiltration(
  api: Typescript,
  source: ts.SourceFile,
  cwd: string,
): GeneratedTestDiagnostic[] {
  const diagnostics: GeneratedTestDiagnostic[] = [];
  const add = (node: ts.Node, message: string): void => {
    diagnostics.push(locate(source, cwd, node, 'unsafe_api', message));
  };
  const visit = (node: ts.Node): void => {
    if (api.isIdentifier(node) && !isNameOnly(api, node)) {
      if (BANNED_GLOBALS.has(node.text)) {
        add(
          node,
          `\`${node.text}\` is not allowed in generated tests: reach the app through ` +
            'Playwright (`page`, `request`) only.',
        );
      } else if (node.text === 'process' && !isNamedEnvRead(api, node)) {
        add(
          node,
          'Generated tests may use `process` only to read one named variable ' +
            '(`process.env.NAME`), never the whole environment or other process APIs.',
        );
      }
    }
    if (api.isPropertyAccessExpression(node)) {
      const owner = node.expression;
      const member = node.name.text;
      if (
        BANNED_MEMBERS.has(member) ||
        (api.isIdentifier(owner) && GLOBAL_OBJECTS.has(owner.text) && BANNED_GLOBALS.has(member))
      ) {
        add(node, `\`${node.getText(source)}\` is not allowed in generated tests.`);
      }
    }
    if (
      api.isElementAccessExpression(node) &&
      api.isIdentifier(node.expression) &&
      GLOBAL_OBJECTS.has(node.expression.text)
    ) {
      add(
        node,
        `Computed access on \`${node.expression.text}\` is not allowed in generated tests.`,
      );
    }
    // `baseURL: 'https://elsewhere'` (test.use, request.newContext) would aim every relative
    // request at another origin.
    if (
      api.isPropertyAssignment(node) &&
      (api.isIdentifier(node.name) || api.isStringLiteral(node.name)) &&
      node.name.text === 'baseURL'
    ) {
      const prefix = literalPrefix(api, node.initializer);
      if (prefix !== undefined && ABSOLUTE_URL.test(prefix)) {
        add(
          node.initializer,
          'A hard-coded absolute `baseURL` is not allowed: the base URL comes from the ' +
            'configured app (Playwright config or the environment).',
        );
      }
    }
    if (api.isCallExpression(node) && api.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      const target = node.arguments[0];
      if (NETWORK_METHODS.has(method) && target !== undefined) {
        const prefix = literalPrefix(api, target);
        if (prefix !== undefined && ABSOLUTE_URL.test(prefix)) {
          add(
            target,
            `\`${method}\` to an absolute URL is not allowed: use a path relative to the ` +
              "app's baseURL, so generated tests only ever reach the app under test.",
          );
        }
      }
    }
    api.forEachChild(node, visit);
  };
  visit(source);
  return diagnostics;
}
