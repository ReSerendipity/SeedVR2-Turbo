/**
 * 对比查看器生命周期回归（审查报告 P1-2）。
 *
 * 缺陷：`initCompareSlider` 不销毁旧实例，且 `destroy()` 只清拖拽与 resize，
 * wheel/keydown/dblclick/toolbar/放大镜/imageLoad 监听永不移除。于是每点一次
 * 「再次修复」就在同一个 `#compareViewport` 上叠加一整套监听：滚轮一次触发 N 次
 * 缩放、键盘一次平移 N 步、toolbar 一次点击叠加 N 次。
 *
 * 判据（行为级，不依赖 CDP `getEventListeners`）：
 * 把 `CompareSlider.prototype._applyMag` 包一层计数器（所有实例共享原型，
 * 旧实例的监听也会打到同一个包装函数），随后在 viewport 上派发 **一次** wheel 事件。
 * 监听去重正确时计数为 1；泄漏时等于累计初始化次数。
 */
import { test, expect } from '@playwright/test';
import { ImageRestorePage } from '../pages/image-restore.page';
import { setupAllMocks } from '../fixtures/api-mocks';

test.describe('Compare viewer lifecycle', () => {
  test('re-initialising CompareSlider does not stack wheel listeners', async ({ page }) => {
    await setupAllMocks(page);
    const imagePage = new ImageRestorePage(page);
    await imagePage.goto();

    const counts = await page.evaluate(() => {
      const w = window as unknown as {
        SeedVR2?: { initCompareSlider: (a: string, b: string, c: string) => unknown };
        __svZoomCalls?: number;
      };
      if (!w.SeedVR2) return null;

      w.__svZoomCalls = 0;
      const init = () => w.SeedVR2!.initCompareSlider('compareContainer', 'compareSlider', 'compareAfter');

      // 在原型上装计数器（实例方法在构造后被闭包捕获，必须从原型改）
      const first = init();
      const proto = Object.getPrototypeOf(first) as {
        _applyMag?: (...args: unknown[]) => unknown;
        __svPatched?: boolean;
      };
      if (!proto.__svPatched && typeof proto._applyMag === 'function') {
        const orig = proto._applyMag;
        proto._applyMag = function patched(this: unknown, ...args: unknown[]) {
          w.__svZoomCalls = (w.__svZoomCalls || 0) + 1;
          return orig.apply(this, args);
        };
        proto.__svPatched = true;
      }

      const viewport = document.getElementById('compareViewport')!;
      const fireWheel = () => {
        w.__svZoomCalls = 0;
        viewport.dispatchEvent(
          new WheelEvent('wheel', { deltaY: -120, clientX: 200, clientY: 200, bubbles: true, cancelable: true }),
        );
        return w.__svZoomCalls || 0;
      };

      const afterFirstInit = fireWheel();
      // 连续再初始化 4 次（模拟连续「再次修复」）
      for (let i = 0; i < 4; i += 1) init();
      const afterFiveInits = fireWheel();

      return { afterFirstInit, afterFiveInits };
    });

    expect(counts, 'SeedVR2 未挂到 window，无法初始化对比查看器').not.toBeNull();
    expect(counts!.afterFirstInit, '单次初始化后，一次滚轮应只触发一次缩放').toBe(1);
    expect(
      counts!.afterFiveInits,
      '重复初始化不得叠加 wheel 监听（旧实例必须先 destroy）',
    ).toBe(1);
  });
});
