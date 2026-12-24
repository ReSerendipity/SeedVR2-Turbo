/**
 * 设置页「桌面应用」分区回归（B13）。
 *
 * 该分区只在桌面壳内渲染（桥接注入 `window.__seedvr2Shell`）；浏览器模式必须整段隐藏，
 * 否则用户会看到一屏点了没反应的开关。壳内则要：读回壳配置 → 三态回填 → 改动即落盘。
 */
import { test, expect } from '@playwright/test';
import { setupAllMocks } from '../fixtures/api-mocks';
import { closeSseBeforeNavigation } from '../utils/wait-helpers';

test.describe('Desktop preferences panel', () => {
  test('stays hidden in browser mode (no shell bridge)', async ({ page }) => {
    await setupAllMocks(page);
    await closeSseBeforeNavigation(page);
    await page.goto('/settings', { waitUntil: 'domcontentloaded' });

    const panel = page.locator('#desktopPrefsPanel');
    await expect(panel).toHaveCount(1);
    await expect(panel).toBeHidden();
  });

  test('renders shell config and persists toggles when the bridge exists', async ({ page }) => {
    // 桥接由 Tauri 注入，浏览器 E2E 里用同形桩替代
    await page.addInitScript(() => {
      const w = window as unknown as { __svCalls?: Record<string, unknown>; __seedvr2Shell?: unknown };
      w.__svCalls = {};
      w.__seedvr2Shell = {
        getAppConfig: () =>
          Promise.resolve({ close_to_tray: true, notification_sound: false, auto_check_update: true }),
        setCloseToTray: (v: boolean) => {
          (w.__svCalls as Record<string, unknown>).closeToTray = v;
          return Promise.resolve();
        },
        setNotificationSound: (v: boolean) => {
          (w.__svCalls as Record<string, unknown>).notificationSound = v;
          return Promise.resolve();
        },
        setAutoCheckUpdate: (v: boolean) => {
          (w.__svCalls as Record<string, unknown>).autoCheckUpdate = v;
          return Promise.resolve();
        },
        openLogDir: () => {
          (w.__svCalls as Record<string, unknown>).openLogDir = true;
          return Promise.resolve();
        },
        triggerCheckUpdate: () => {
          (w.__svCalls as Record<string, unknown>).checkUpdate = true;
          return Promise.resolve(null);
        },
      };
    });

    await setupAllMocks(page);
    await closeSseBeforeNavigation(page);
    await page.goto('/settings', { waitUntil: 'domcontentloaded' });

    const panel = page.locator('#desktopPrefsPanel');
    await expect(panel).toBeVisible();

    const closeToTray = page.locator('#desktopCloseToTray');
    const sound = page.locator('#desktopNotificationSound');
    const autoCheck = page.locator('#desktopAutoCheckUpdate');
    await expect(closeToTray).toBeChecked();
    await expect(sound).not.toBeChecked();
    await expect(autoCheck).toBeChecked();

    // 改动即落盘：三条偏好各自调用对应命令
    await sound.check();
    await closeToTray.uncheck();
    await autoCheck.uncheck();
    await expect
      .poll(() =>
        page.evaluate(() => {
          const c = (window as unknown as { __svCalls: Record<string, unknown> }).__svCalls;
          return [c.closeToTray, c.notificationSound, c.autoCheckUpdate];
        }),
      )
      .toEqual([false, true, false]);

    // 两个按钮分别触发壳命令
    await page.locator('#btnDesktopOpenLogs').click();
    await page.locator('#btnDesktopCheckUpdate').click();
    await expect
      .poll(() =>
        page.evaluate(() => {
          const c = (window as unknown as { __svCalls: Record<string, unknown> }).__svCalls;
          return [c.openLogDir === true, c.checkUpdate === true];
        }),
      )
      .toEqual([true, true]);
  });
});
