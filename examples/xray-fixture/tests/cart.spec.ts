import { test, expect } from '@playwright/test';

// A UI-only test: it asserts the visible cart state and passes regardless of
// whether the backend /api/cart succeeded. This is the whole point of the demo —
// the UI is green, so a screenshot/locator test is happy, but xray sees that the
// backend diverged (a 500 or a response-shape change) and reports
// `backend_divergence`.

test('clicks Load cart and sees a cart-ready message', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('load-cart').click();
  // "Cart ready (...)" renders in healthy, error, AND schema-change modes — the
  // UI degrades gracefully, so this assertion is green either way.
  await expect(page.getByTestId('cart-status')).toContainText('Cart ready');
});
