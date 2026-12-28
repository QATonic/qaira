import { describe, expect, it } from 'vitest';
import { extractLocatorFromError } from '../../../src/healing/extract-locator.js';

describe('extractLocatorFromError', () => {
  it('returns a direct page.* expression', () => {
    expect(extractLocatorFromError("page.getByTestId('save') resolved to 0 elements")).toBe(
      "page.getByTestId('save')",
    );
  });

  it('prefers the call log locator over other locators in the code frame (live finding Q1)', () => {
    // The code frame shows neighbouring source lines; the call log names the
    // locator Playwright was actually waiting for when it timed out.
    const error = [
      'TimeoutError: locator.click: Timeout 5000ms exceeded.',
      'Call log:',
      "  - waiting for getByTestId('login-submit')",
      '',
      '   8 |   await page.goto("/");',
      "   9 |   await page.getByTestId('username').fill('alice');",
      "> 10 |   await page.getByTestId('login-submit').click();",
      '     |                                          ^',
    ].join('\n');
    expect(extractLocatorFromError(error)).toBe("page.getByTestId('login-submit')");
  });

  it('uses the expect "Locator:" line when there is no call log', () => {
    const error = [
      'Error: expect(locator).toBeVisible() failed',
      '',
      "Locator: getByRole('heading', { name: 'Welcome' })",
      'Expected: visible',
      '',
      "   4 |   await page.getByTestId('greet').click();",
      "> 5 |   await expect(page.getByRole('heading', { name: 'Welcome' })).toBeVisible();",
    ].join('\n');
    expect(extractLocatorFromError(error)).toBe("page.getByRole('heading', { name: 'Welcome' })");
  });

  it('takes the marked (>) code-frame line before earlier lines', () => {
    const error = [
      'Error: strict mode violation',
      "   3 |   await page.getByTestId('first').click();",
      "> 4 |   await page.getByLabel('Email').fill('x');",
    ].join('\n');
    expect(extractLocatorFromError(error)).toBe("page.getByLabel('Email')");
  });

  it('recognises every getBy* locator and locator(css)', () => {
    expect(extractLocatorFromError("  - waiting for getByPlaceholder('Search')")).toBe(
      "page.getByPlaceholder('Search')",
    );
    expect(extractLocatorFromError("  - waiting for locator('#user-name')")).toBe(
      "page.locator('#user-name')",
    );
  });

  it('returns null when no locator is present', () => {
    expect(extractLocatorFromError('net::ERR_CONNECTION_REFUSED')).toBeNull();
  });
});
