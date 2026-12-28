import { expect, test } from '@playwright/test';

test('dashboard greets the user by full name', async ({ page }) => {
  await page.goto('/dashboard.html');
  await expect(page.getByTestId('greeting')).toHaveText('Hello, Ada Lovelace', { timeout: 3000 });
});
