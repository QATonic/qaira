import { describe, expect, it } from 'vitest';
import { guardLocatorOnlyPatch } from '../../../src/healing/guard-locator-only-patch.js';
import { narrowLocatorPatch } from '../../../src/healing/narrow-locator-patch.js';

describe('narrowLocatorPatch (live finding Q2)', () => {
  it('narrows a page-object assignment to the locator calls', () => {
    expect(
      narrowLocatorPatch({
        oldLocator: "this.submit = this.page.getByTestId('login-btn');",
        newLocator: "this.submit = this.page.getByTestId('login-button');",
      }),
    ).toEqual({
      oldLocator: "this.page.getByTestId('login-btn')",
      newLocator: "this.page.getByTestId('login-button')",
    });
  });

  it('narrows a class field initializer', () => {
    expect(
      narrowLocatorPatch({
        oldLocator: "readonly submit = this.page.locator('#login');",
        newLocator: "readonly submit = this.page.getByRole('button', { name: 'Log in' });",
      }),
    ).toEqual({
      oldLocator: "this.page.locator('#login')",
      newLocator: "this.page.getByRole('button', { name: 'Log in' })",
    });
  });

  it('narrows an action statement and keeps a positional chain whole', () => {
    expect(
      narrowLocatorPatch({
        oldLocator: "await page.getByText('Add').first().click();",
        newLocator: "await page.getByRole('button', { name: 'Add' }).first().click();",
      }),
    ).toEqual({
      oldLocator: "page.getByText('Add').first()",
      newLocator: "page.getByRole('button', { name: 'Add' }).first()",
    });
  });

  it('leaves a bare locator patch unchanged', () => {
    const patch = { oldLocator: "page.getByTestId('a')", newLocator: "page.getByTestId('b')" };
    expect(narrowLocatorPatch(patch)).toBe(patch);
  });

  it('does not narrow when the surrounding statement changes', () => {
    const patch = {
      oldLocator: "await page.getByTestId('a').click();",
      newLocator: "await page.getByTestId('b').dblclick();",
    };
    expect(narrowLocatorPatch(patch)).toBe(patch);
  });

  it('produces a patch the locator-only guard accepts', () => {
    const contents = [
      "import type { Page } from '@playwright/test';",
      'export class LoginPage {',
      '  readonly submit;',
      '  constructor(private readonly page: Page) {',
      "    this.submit = this.page.getByTestId('login-btn');",
      '  }',
      '}',
    ].join('\n');
    const narrowed = narrowLocatorPatch({
      oldLocator: "this.submit = this.page.getByTestId('login-btn');",
      newLocator: "this.submit = this.page.getByTestId('login-button');",
    });
    expect(guardLocatorOnlyPatch({ fileName: 'LoginPage.po.ts', contents, ...narrowed })).toEqual({
      status: 'passed',
      anchor: 'this.page',
    });
  });
});
