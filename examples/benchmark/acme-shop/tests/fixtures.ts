// acme-shop's own Playwright fixtures: the benchmark's project-fixtures
// scenario points `testing.fixtures` here, and generated tests use them.
import { test as base, expect, type Page } from '@playwright/test';

export const test = base.extend<{ signedInPage: Page }>({
  // A page already signed in as Ada (a member), without going through the form.
  signedInPage: async ({ page, baseURL }, use) => {
    const url = baseURL ?? 'http://127.0.0.1:4100';
    await page.context().addCookies([
      { name: 'session', value: 'ada', url },
      { name: 'role', value: 'member', url },
    ]);
    await use(page);
  },
});

export { expect };
