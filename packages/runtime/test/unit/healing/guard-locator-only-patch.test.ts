import { describe, expect, it } from 'vitest';
import { guardLocatorOnlyPatch } from '../../../src/healing/guard-locator-only-patch.js';

const OLD_LOCATOR = "page.getByTestId('login-submit')";
const SOURCE = `import { test, expect } from '@playwright/test';

test('signs in', async ({ page }) => {
  await ${OLD_LOCATOR}.click();
  await expect(page).toHaveURL('/dashboard');
});
`;

function guard(newLocator: string, contents = SOURCE, oldLocator = OLD_LOCATOR) {
  return guardLocatorOnlyPatch({
    fileName: 'tests/login.spec.ts',
    contents,
    oldLocator,
    newLocator,
  });
}

describe('guardLocatorOnlyPatch', () => {
  it('accepts a side-effect-free locator change rooted at the same page', () => {
    expect(guard("page.getByRole('button', { name: /sign in/i })")).toEqual({
      status: 'passed',
      anchor: 'page',
    });
  });

  it('accepts nested frame and filter locator builders', () => {
    expect(
      guard(
        "page.frameLocator('#auth').getByRole('form').filter({ has: page.getByText('Sign in') })",
      ),
    ).toEqual({ status: 'passed', anchor: 'page' });
  });

  it('accepts non-mutating literal, collection, and property-path arguments', () => {
    expect(
      guard(
        'page.locator(selector.path, { hasText: /ready/i, visible: true, count: -1, extra: null, values: [label, this.name] })',
      ),
    ).toEqual({ status: 'passed', anchor: 'page' });
  });

  it('accepts a stable page-object property root', () => {
    const oldLocator = "this.page.getByTestId('login-submit')";
    const contents = `class Login { async submit() { await ${oldLocator}.click(); } }\n`;
    expect(guard("this.page.getByRole('button')", contents, oldLocator)).toEqual({
      status: 'passed',
      anchor: 'this.page',
    });
  });

  it.each(['first', 'last', 'nth'])('rejects positional .%s() selectors', (method) => {
    const args = method === 'nth' ? '0' : '';
    const result = guard(`page.getByRole('button').${method}(${args})`);
    expect(result.status).toBe('failed');
    if (result.status === 'failed') expect(result.detail).toMatch(/positional locator/i);
  });

  it('rejects a statement injection even when the resulting file would parse', () => {
    const result = guard(
      "page.getByRole('button'); test.skip('disabled'); page.getByRole('button')",
    );
    expect(result.status).toBe('failed');
    if (result.status === 'failed')
      expect(result.detail).toMatch(/single valid TypeScript expression/i);
  });

  it('rejects comma expressions that switch the locator target', () => {
    const result = guard("page.getByRole('button'), page.getByRole('link')");
    expect(result.status).toBe('failed');
    if (result.status === 'failed') expect(result.detail).toMatch(/one locator call expression/i);
  });

  it('rejects actions embedded in the proposed locator', () => {
    const result = guard("page.getByRole('button').click()");
    expect(result.status).toBe('failed');
    if (result.status === 'failed')
      expect(result.detail).toMatch(/not a locator-building operation/i);
  });

  it('rejects side-effecting locator arguments', () => {
    expect(guard('page.getByText(++counter)')).toEqual({
      status: 'failed',
      detail: 'locator options cannot contain update expressions',
    });
  });

  it.each([
    ['optional calls', "page.getByText?.('Sign in')", /direct property access/i],
    ['computed calls', "page['getByText']('Sign in')", /direct property access/i],
    ['spread call arguments', 'page.getByText(...labels)', /spread arguments/i],
    [
      'spread array values',
      "page.locator('button', { values: [...labels] })",
      /spread expressions/i,
    ],
    ['spread object values', "page.getByRole('button', { ...options })", /plain data/i],
    [
      'object accessors',
      "page.getByRole('button', { get name() { return 'Sign in'; } })",
      /plain data/i,
    ],
    ['assignment expressions', "page.getByText((label = 'Sign in'))", /BinaryExpression/i],
    [
      'unstable roots',
      "(usePopup ? popupPage : page).getByText('Sign in')",
      /stable page or page-object path/i,
    ],
    ['call-rooted property values', 'page.getByText(getPage().label)', /read-only property paths/i],
  ] as const)('rejects %s', (_case, locator, detail) => {
    const result = guard(locator);
    expect(result.status).toBe('failed');
    if (result.status === 'failed') expect(result.detail).toMatch(detail);
  });

  it.each([
    "page.locator('x', { values: [page.locator('a'), popupPage.locator('b')] })",
    "page.locator('x', { one: page.locator('a'), two: popupPage.locator('b') })",
  ])('rejects mixed locator roots inside option collections', (locator) => {
    const result = guard(locator);
    expect(result.status).toBe('failed');
    if (result.status === 'failed') expect(result.detail).toMatch(/cannot mix page-object roots/i);
  });

  it('rejects a change to a different page-object root', () => {
    const result = guard("adminPage.getByRole('button')");
    expect(result).toEqual({
      status: 'failed',
      detail: 'locator root changed from page to adminPage',
    });
  });

  it('rejects locator-shaped text that is only inside a string', () => {
    const contents = `const note = ${JSON.stringify(OLD_LOCATOR)};\n`;
    const result = guard("page.getByRole('button')", contents);
    expect(result.status).toBe('failed');
    if (result.status === 'failed')
      expect(result.detail).toMatch(/not exactly one locator call AST node/i);
  });

  it('rejects a syntactically invalid source file', () => {
    const contents = `async function broken( { await ${OLD_LOCATOR}.click(); }\n`;
    expect(guard("page.getByRole('button')", contents)).toEqual({
      status: 'failed',
      detail: 'source file must parse before locator-only healing',
    });
  });

  it('rejects an old expression that is not locator-only', () => {
    const oldLocator = "page.getByText('Sign in').click()";
    const contents = `async function submit() { await ${oldLocator}; }\n`;
    const result = guard("page.getByRole('button')", contents, oldLocator);
    expect(result.status).toBe('failed');
    if (result.status === 'failed')
      expect(result.detail).toMatch(/old locator.*not a locator-building/i);
  });

  it('allows a positional selector already in source to be replaced by a deterministic locator', () => {
    const oldLocator = "page.getByRole('button').first()";
    const contents = `async function use(page: unknown) { await ${oldLocator}.click(); }\n`;
    expect(guard("page.getByTestId('login-submit')", contents, oldLocator)).toEqual({
      status: 'passed',
      anchor: 'page',
    });
  });

  it('rejects a nested locator rooted in another page object', () => {
    const result = guard("page.getByRole('form').filter({ has: popupPage.getByText('Sign in') })");
    expect(result.status).toBe('failed');
    if (result.status === 'failed') expect(result.detail).toMatch(/nested locator root changed/i);
  });
});
