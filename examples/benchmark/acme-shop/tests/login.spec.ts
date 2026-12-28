import { expect, test } from '@playwright/test';

test('signs in and reaches the dashboard', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Email').fill('ada@acme.test');
  await page.getByLabel('Password').fill('analytical');
  await page.getByTestId('login-btn').click({ timeout: 3000 });
  await expect(page).toHaveURL(/dashboard/);
});
