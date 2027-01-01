/** UI-01 回归：模态/Toast/引导层的层级与过渡不被重复 CSS 规则倒置。 */
import { test, expect } from '@playwright/test';
import { closeSseBeforeNavigation } from '@utils/wait-helpers';

test.describe('CSS overlay cascade regression', () => {
  test('toast renders above modal and modal transition is scoped', async ({ page }) => {
    await closeSseBeforeNavigation(page);
    await page.goto('/restore', { waitUntil: 'domcontentloaded' });
    const metrics = await page.evaluate(() => {
      const modal = document.querySelector('.sv-modal-overlay');
      const toast = document.getElementById('toastContainer');
      return {
        modalZ: parseInt(getComputedStyle(modal!).zIndex, 10) || 0,
        toastZ: parseInt(getComputedStyle(toast!).zIndex, 10) || 0,
        transition: getComputedStyle(modal!).transitionProperty,
      };
    });
    expect(metrics.modalZ).toBeGreaterThanOrEqual(9000);
    expect(metrics.toastZ).toBeGreaterThan(metrics.modalZ);
    expect(metrics.transition).not.toContain('all');
  });
});
