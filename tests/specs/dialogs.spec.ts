/**
 * 统一确认/输入弹窗 + 错误可行动化回归（D3 / D4）。
 *
 * D3：原生 `window.confirm/prompt` 会绕过设计系统（无主题、无 i18n、无焦点陷阱），
 *     且在桌面壳的 WebView 里样式完全脱节。现统一为 `SeedVR2.confirmAsync/promptAsync`
 *     （class 驱动 + ESC/点遮罩取消 + 焦点陷阱 + Promise 返回值）。
 * D4：错误 toast 的按钮不再一律「重试」，而是按错误类型给「下一步」。
 */
import { test, expect } from '@playwright/test';
import { ImageRestorePage } from '../pages/image-restore.page';
import { setupAllMocks } from '../fixtures/api-mocks';

test.describe('Unified dialogs', () => {
  test.beforeEach(async ({ page }) => {
    await setupAllMocks(page);
    const restorePage = new ImageRestorePage(page);
    await restorePage.goto();
  });

  test('confirmAsync resolves true on confirm, false on Escape, and uses app styling', async ({ page }) => {
    const confirmed = await page.evaluate(async () => {
      const w = window as unknown as {
        SeedVR2: { confirmAsync: (t: string, m: string) => Promise<boolean> };
      };
      const pending = w.SeedVR2.confirmAsync('Dialog title', 'Dialog body');
      const overlays = document.querySelectorAll('.sv-modal-overlay.show');
      const overlay = overlays[overlays.length - 1] as HTMLElement | null;
      if (!overlay) return 'no-overlay';
      const okBtn = overlay.querySelector('[data-dialog-ok]') as HTMLElement | null;
      if (!okBtn) return 'no-confirm-button';
      okBtn.click();
      return (await pending) === true ? 'confirmed' : 'wrong-value';
    });
    expect(confirmed).toBe('confirmed');

    const cancelled = await page.evaluate(async () => {
      const w = window as unknown as {
        SeedVR2: { confirmAsync: (t: string, m: string) => Promise<boolean> };
      };
      const pending = w.SeedVR2.confirmAsync('Dialog title', 'Dialog body');
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return (await pending) === false ? 'cancelled' : 'wrong-value';
    });
    expect(cancelled).toBe('cancelled');

    // 弹窗必须走应用样式（.sv-modal 系列），且不含内联样式（CSP 只允许 CSSOM）
    const styled = await page.evaluate(async () => {
      const w = window as unknown as {
        SeedVR2: { confirmAsync: (t: string, m: string) => Promise<boolean> };
      };
      const pending = w.SeedVR2.confirmAsync('Dialog title', 'Dialog body');
      const overlays = document.querySelectorAll('.sv-modal-overlay.show');
      const overlay = overlays[overlays.length - 1] as HTMLElement;
      const modal = overlay.querySelector('.sv-modal');
      const hasStyleAttr = overlay.innerHTML.includes('style="');
      (overlay.querySelector('[data-dialog-cancel]') as HTMLElement).click();
      await pending;
      return { hasModal: !!modal, hasStyleAttr };
    });
    expect(styled.hasModal, '弹窗应使用 .sv-modal 结构（设计系统样式）').toBe(true);
    expect(styled.hasStyleAttr, '弹窗不得使用内联 style（CSP style-src 已禁用 unsafe-inline）').toBe(false);
  });

  test('promptAsync returns the trimmed value and null on cancel', async ({ page }) => {
    const ok = await page.evaluate(async () => {
      const w = window as unknown as {
        SeedVR2: { promptAsync: (t: string, v?: string) => Promise<string | null> };
      };
      const pending = w.SeedVR2.promptAsync('Name', 'default');
      // 上一个弹窗有 200ms 退出动画，仍可能在 DOM 里；必须取最后一个 overlay
      const overlays = document.querySelectorAll('.sv-modal-overlay');
      const overlay = overlays[overlays.length - 1] as HTMLElement | null;
      const input = overlay && (overlay.querySelector('.sv-dialog-input') as HTMLInputElement | null);
      if (!overlay || !input) return 'no-input';
      input.value = '  my preset  ';
      (overlay.querySelector('[data-dialog-ok]') as HTMLElement).click();
      return await pending;
    });
    expect(ok).toBe('my preset');

    const cancelled = await page.evaluate(async () => {
      const w = window as unknown as {
        SeedVR2: { promptAsync: (t: string, v?: string) => Promise<string | null> };
      };
      const pending = w.SeedVR2.promptAsync('Name', 'default');
      const overlays = document.querySelectorAll('.sv-modal-overlay');
      const overlay = overlays[overlays.length - 1] as HTMLElement | null;
      if (!overlay) return 'no-overlay';
      (overlay.querySelector('[data-dialog-cancel]') as HTMLElement).click();
      return await pending;
    });
    expect(cancelled).toBeNull();
  });
});

test.describe('Actionable error toasts', () => {
  test.beforeEach(async ({ page }) => {
    await setupAllMocks(page);
    const restorePage = new ImageRestorePage(page);
    await restorePage.goto();
  });

  test('error toast offers a type-specific next step', async ({ page }) => {
    const labels = await page.evaluate(() => {
      const w = window as unknown as { SeedVR2: { toast: (m: string, t?: string) => void } };
      const readAction = (message: string): string | null => {
        w.SeedVR2.toast(message, 'error');
        const toasts = document.querySelectorAll('#toastContainer .sv-toast');
        const last = toasts[toasts.length - 1];
        const btn = last && last.querySelector('.sv-toast-action');
        return btn ? btn.textContent : null;
      };
      const dict = (window as unknown as { __I18N__?: Record<string, string> }).__I18N__ || {};
      return {
        oom: readAction('显存不足：CUDA out of memory'),
        allowlist: readAction('403 Forbidden：该目录不在允许扫描列表'),
        tooLarge: readAction('文件大小超过限制（最大 50MB）'),
        generic: readAction('未知错误'),
        expectedOom: dict['error.action_apply_recommend'] ?? '',
        expectedAllowlist: dict['error.action_manage_allowlist'] ?? '',
        expectedTooLarge: dict['error.action_use_batch'] ?? '',
        expectedRetry: dict['error.action_retry'] ?? '',
      };
    });

    expect(labels.expectedOom).not.toBe('');
    expect(labels.oom).toBe(labels.expectedOom);
    expect(labels.allowlist).toBe(labels.expectedAllowlist);
    expect(labels.tooLarge).toBe(labels.expectedTooLarge);
    // 无法归类时降级为「重试」，不得出现空按钮
    expect(labels.generic).toBe(labels.expectedRetry);
  });

  test('apply-recommend action invokes the restore page recommend button', async ({ page }) => {
    const clicks = await page.evaluate(() => {
      const w = window as unknown as { SeedVR2: { toast: (m: string, t?: string) => void } };
      const btn = document.getElementById('btnApplyRecommend');
      if (!btn) return -1;
      let n = 0;
      btn.addEventListener('click', () => { n += 1; });
      w.SeedVR2.toast('显存不足：CUDA out of memory', 'error');
      const toasts = document.querySelectorAll('#toastContainer .sv-toast');
      const last = toasts[toasts.length - 1];
      (last.querySelector('.sv-toast-action') as HTMLElement).click();
      return n;
    });
    expect(clicks, '「应用推荐参数」必须真的触发 VRAM 推荐入口').toBe(1);
  });
});
