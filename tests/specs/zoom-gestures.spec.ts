/**
 * §6 专项回归：系统缩放（125%/150%/200%）与对比滑块触屏手势。
 *
 * 1. 缩放：以 CSS zoom 模拟系统/浏览器缩放（Chromium 下与设备像素缩放对 CSS 布局
 *    的影响等价：有效视口变窄、字号与工具条等比放大），断言各页无横向溢出、
 *    画布工具条与关键控件不越界。
 * 2. 手势：对比查看器单指拖分割线改变 clipPath、双指捏合改变缩放 transform、
 *    画布外 touchmove 不阻止页面滚动（手势与页面滚动区分）。
 */
import { test, expect } from '@playwright/test';
import { BasePage } from '../pages/base.page';
import { setupAllMocks } from '../fixtures/api-mocks';
import { closeSseBeforeNavigation } from '@utils/wait-helpers';

const ZOOM_LEVELS = [1.25, 1.5, 2.0];

test.describe('System zoom 125% / 150% / 200%', () => {
  // 系统/浏览器缩放针对桌面/笔记本视口（§6）；375px 手机视口再叠 200% 缩放会
  // 得到 ~187 CSS px 的极窄有效视口，任何响应式布局都无法避免溢出，不属于该场景。
  test.use({ viewport: { width: 1366, height: 768 } });

  for (const zoom of ZOOM_LEVELS) {
    test(`restore page toolbar has no horizontal overflow at ${Math.round(zoom * 100)}% zoom`, async ({ page }) => {
      await setupAllMocks(page);
      const base = new BasePage(page);
      await base.navigate('/restore');
      await page.evaluate((z) => {
        (document.documentElement as HTMLElement).style.zoom = String(z);
      }, zoom);
      await page.waitForTimeout(100);

      const metrics = await page.evaluate(() => {
        const doc = document.documentElement;
        const toolbar = document.getElementById('canvasToolbar');
        const tbRect = toolbar ? toolbar.getBoundingClientRect() : null;
        return {
          docScrollW: doc.scrollWidth,
          docClientW: doc.clientWidth,
          toolbarScrollW: toolbar ? toolbar.scrollWidth : 0,
          toolbarClientW: toolbar ? toolbar.clientWidth : 0,
          toolbarRight: tbRect ? tbRect.right : 0,
          viewportW: window.innerWidth,
        };
      });
      // 允许 2px 亚像素误差；缩放后不得出现页面横向滚动条，工具条可用内部横向滚动兜底但不得越出视口
      expect(metrics.docScrollW, `document 横向溢出 @${zoom}`).toBeLessThanOrEqual(metrics.docClientW + 2);
      expect(metrics.toolbarRight, `工具条超出视口 @${zoom}`).toBeLessThanOrEqual(metrics.viewportW + 2);
      expect(metrics.toolbarClientW, `工具条应有可用宽度 @${zoom}`).toBeGreaterThan(0);
    });
  }

  test('all primary pages avoid horizontal overflow at 150% zoom', async ({ page }) => {
    await setupAllMocks(page);
    for (const path of ['/', '/restore', '/history', '/settings']) {
      await closeSseBeforeNavigation(page);
      await page.goto(path, { waitUntil: 'domcontentloaded' });
      await page.evaluate(() => { (document.documentElement as HTMLElement).style.zoom = '1.5'; });
      await page.waitForTimeout(80);
      const overflow = await page.evaluate(() =>
        document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, `${path} @150% 横向溢出`).toBeLessThanOrEqual(2);
    }
  });
});

test.describe('Compare slider touch gestures', () => {
  // WebKit / Firefox 不暴露 Touch 构造函数（Illegal constructor / Touch is not defined），
  // 无法在页面内合成触摸事件；手势逻辑本身与浏览器无关，已由 Chromium 验证。
  test.skip(({ browserName }) => browserName !== 'chromium', '仅 Chromium 支持 Touch 构造函数合成触摸事件');

  test('single-finger drag moves divider; two-finger pinch zooms; outside touch scrolls page', async ({ page }) => {
    await setupAllMocks(page);
    const base = new BasePage(page);
    await base.navigate('/restore');

    const result = await page.evaluate(async () => {
      const w = window as unknown as {
        SeedVR2?: { initCompareSlider: (a: string, b: string, c: string) => unknown };
      };
      if (!w.SeedVR2) return null;
      // 给对比两层注入 1x1 透明 PNG 以便加载对齐完成
      const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
      (document.getElementById('compareBefore') as HTMLImageElement).src = png;
      (document.getElementById('compareAfterImg') as HTMLImageElement).src = png;
      const card = document.getElementById('compareCard')!;
      card.classList.remove('sv-hidden');
      const slider = w.SeedVR2.initCompareSlider('compareContainer', 'compareSlider', 'compareAfter');
      const afterEl = document.getElementById('compareAfter')!;
      const viewport = document.getElementById('compareViewport')!;
      const container = document.getElementById('compareContainer')!;

      const sliderEl = document.getElementById('compareSlider')!;
      const touchEvt = (type: string, touches: Array<{ x: number; y: number }>, target: EventTarget) => {
        const list = touches.map((p, i) => new Touch({ identifier: i + 1, target: sliderEl, clientX: p.x, clientY: p.y }));
        const e = new TouchEvent(type, {
          bubbles: true, cancelable: true, touches: list,
          targetTouches: list, changedTouches: list,
        });
        target.dispatchEvent(e);
        return e.defaultPrevented;
      };

      // 单指拖分割线：从 50% 拖到 70%
      const beforeClip = afterEl.style.clipPath;
      const rect = container.getBoundingClientRect();
      touchEvt('touchstart', [{ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }], sliderEl);
      touchEvt('touchmove', [{ x: rect.left + rect.width * 0.7, y: rect.top + rect.height / 2 }], document);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      const afterClip = afterEl.style.clipPath;
      touchEvt('touchend', [], document);

      // 双指捏合：距离 100 → 200（放大）
      const beforeTransform = container.style.transform;
      const cx = rect.left + rect.width / 2, cy = rect.top + rect.height / 2;
      touchEvt('touchstart', [{ x: cx - 50, y: cy }, { x: cx + 50, y: cy }], viewport);
      touchEvt('touchmove', [{ x: cx - 100, y: cy }, { x: cx + 100, y: cy }], viewport);
      const afterTransform = container.style.transform;
      touchEvt('touchend', [], viewport);

      // 画布外 touchmove 不应被对比阻止（页面可正常滚动）
      const outside = document.getElementById('mainNav') || document.body;
      const outsidePrevented = touchEvt('touchmove', [{ x: 20, y: 20 }], outside);

      return { beforeClip, afterClip, beforeTransform, afterTransform, outsidePrevented, hasSlider: !!slider };
    });

    expect(result, 'SeedVR2 未挂到 window').not.toBeNull();
    expect(result!.hasSlider).toBe(true);
    expect(result!.afterClip, '单指拖动应改变分割线位置').not.toBe(result!.beforeClip);
    expect(result!.afterTransform, '双指捏合应改变缩放 transform').not.toBe(result!.beforeTransform);
    expect(result!.outsidePrevented, '对比画布外的触摸不得阻止页面滚动').toBe(false);
  });
});
