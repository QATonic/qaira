import { expect, test } from '@playwright/test';

test('loads the cart', async ({ page }) => {
  await page.goto('/cart.html');
  await page.getByTestId('load-cart').click();
  await expect(page.getByTestId('cart-status')).toHaveText(/Cart ready/);
});
