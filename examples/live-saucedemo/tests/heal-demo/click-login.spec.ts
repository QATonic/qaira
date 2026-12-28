// Hand-written minimal spec to demonstrate locator self-heal on a CLEAN locator failure.
// The login button locator is intentionally broken (data-test="login-btn-WRONG");
// the real saucedemo value is "login-button". qaira fix should heal it.
import { test, expect } from '@playwright/test';

test.use({ testIdAttribute: 'data-test' });

test('clicks the login button', async ({ page }) => {
  await page.goto('https://www.saucedemo.com');
  await page.getByTestId('username').fill('standard_user');
  await page.getByTestId('password').fill('secret_sauce');
  // Broken locator — real value is 'login-button'.
  await page.getByTestId('login-button').click({ timeout: 8000 });
  await expect(page).toHaveURL(/\/inventory\.html/);
});
