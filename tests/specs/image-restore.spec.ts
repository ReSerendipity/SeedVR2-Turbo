/**
 * Image restore flow test specification for SeedVR2 WebUI.
 *
 * Re-written for the unified restore workbench (restore.html):
 * - single-file mode: upload image -> configure params -> start -> view result
 * - batch mode: set folder path -> scan -> start batch -> poll progress
 * - negative: model not loaded (503), no file/folder selected
 * - parameter configuration on the current template ids
 * - image preview for jpeg/png/webp uploads
 */
import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ImageRestorePage } from '../pages/image-restore.page';
import {
  setupAllMocks,
  mockImageRestoreSuccess,
  mockImageResultSuccess,
  mockScanFolderSuccess,
  mockBatchImageRestoreSuccess,
  mockBatchImageProgressSuccess,
  mock503ModelNotLoaded,
  mockBrowseDirSuccess,
} from '../fixtures/api-mocks';
import { IMAGE_FILES, mockBatchImageResponse } from '../fixtures/test-data';
import {
  waitForToast,
  waitForErrorToast,
  waitForGeometryStable,
  openParamsDrawerIfCollapsed,
  startRestoreButton,
} from '../utils/wait-helpers';

test.describe('Image Restore Flow', () => {
  let imagePage: ImageRestorePage;

  test.beforeEach(async ({ page }) => {
    await setupAllMocks(page);
    imagePage = new ImageRestorePage(page);
    // Dismiss the first-run onboarding modal: a fresh Playwright context has
    // empty localStorage (sv_onboarding_seen_v2), so the modal would show
    // on every test and intercept all pointer events.
    await imagePage.goto();
    // ≤1100px（tablet/mobile）参数侧栏默认收成抽屉。默认保持收起：
    // 抽屉展开时遮罩会拦住画布点击（批量/上传/CTA 用例），只有真要操作侧栏控件的
    // 用例才在用例内部调 openParamsDrawerIfCollapsed() 显式展开。
    // Dismiss the first-run onboarding modal: a fresh Playwright context has
    // empty localStorage (sv_onboarding_seen_v2), so the modal would show
    // on every test and intercept all pointer events.
    await page.evaluate(() => {
      localStorage.setItem('sv_onboarding_seen_v2', '1');
      const modal = document.getElementById('onboardingModal');
      if (modal) {
        modal.classList.remove('show');
        modal.style.display = 'none';
      }
    });
  });

  // ============================================================
  // Positive flow: full image restore pipeline
  // ============================================================

  test.describe('Positive flow (with API mock)', () => {
    test('complete image restore: upload -> configure -> start -> view result', async ({ page }) => {
      // Override the default mock to return completed status with output_path
      await page.route('**/api/restore', async (route) => {
        if (route.request().method() === 'POST') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              task_id: 'test-task-001',
              status: 'completed',
              output_path: 'outputs/image/test-img-001/restored.png',
              message: 'Image restore completed',
            }),
          });
        } else {
          await route.continue();
        }
      });

      // Step 1: Upload an image file
      await imagePage.uploadImage(IMAGE_FILES.jpeg);
      // 上传后画布切到预览区，含 fileInfo 的父容器被 sv-hidden 隐藏（产品行为）。
      // WebKit 对 display:none 祖先下的后代 getComputedStyle 返回 none，Chromium
      // 返回自身指定值，直接断言 CSS display 会跨引擎假红；断言状态机类本身。
      await expect(imagePage.fileInfo).not.toHaveClass(/sv-hidden/);
      await expect(imagePage.fileInfo).toHaveClass(/sv-vis-flex/);
      // 上传后画布切到预览区，拖拽占位（含 fileInfo 的父容器）被隐藏属产品行为

      // Step 2: Configure parameters
      // 侧栏在 ≤1100px 收成抽屉，填参数前先展开
      await openParamsDrawerIfCollapsed(page);
      // 两倍模式默认勾选会禁用分辨率输入，先关闭
      await page.evaluate(() => {
      const toggle = document.getElementById('doubleResToggle') as HTMLInputElement;
      if (toggle && toggle.checked) {
        toggle.checked = false;
        toggle.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
      await imagePage.resolution.fill('1920');

      // Step 3: Start the restore process
      await imagePage.btnStartRestore.click();

      // Step 4: Wait for the result (compare card with before/after)
      await expect(imagePage.compareCard).toBeVisible({ timeout: 15000 });

      // Step 5: Verify download button is available
      await expect(imagePage.btnDownload).toBeVisible();
    });
  });

  // ============================================================
  // Batch from folder
  // ============================================================

  test.describe('Batch from folder', () => {
    test('batch image restore: set folder -> scan -> start -> batch progress appears', async ({ page }) => {
      await mockBatchImageRestoreSuccess(page);
      await mockBatchImageProgressSuccess(page);
      await mockScanFolderSuccess(page);

      await imagePage.switchToBatchMode();
      await expect(imagePage.batchToolbar).toBeVisible();

      // Step 1: Set folder path
      await imagePage.folderPath.fill('C:\\Users\\test\\Images');
      await mockBrowseDirSuccess(page);

      // Step 2: Scan the folder and verify results
      await imagePage.btnScanFolder.click();
      await expect(imagePage.folderScanResults).toBeVisible();
      const scanText = await imagePage.folderScanResults.textContent();
      expect(scanText!.length).toBeGreaterThan(0);

      // Step 3: Start batch restore (confirm dialog appears first)
      await imagePage.btnStartBatch.click();
      await imagePage.confirmAction.click();

      // Step 4: Verify batch progress card appears
      await expect(imagePage.batchProgressCard).toBeVisible();
      await expect(imagePage.batchProgressBar).toBeVisible();
      await expect(imagePage.batchPercentText).toBeVisible();
    });
  });

  // ============================================================
  // Batch results preview (D6)
  // ============================================================

  test.describe('Batch results preview', () => {
    test('completed batch lists thumbnails and opens before/after compare', async ({ page }) => {
      await mockBatchImageRestoreSuccess(page);
      await mockScanFolderSuccess(page);

      const batchId = 'batch-d6';
      // 覆盖 POST /api/restore/batch 本身，使返回的 batch_id 与下方进度/断言一致
      //（**/api/restore/batch/** 不匹配无尾斜杠的集合端点，否则会落到默认 mock 的 batch-img-001）
      await page.route('**/api/restore/batch', async (route) => {
        if (route.request().method() === 'POST') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify(mockBatchImageResponse({ batch_id: batchId })),
          });
          return;
        }
        await route.continue();
      });
      const completedProgress = {
        success: true,
        data: {
          batch_id: batchId,
          status: 'completed',
          progress: 100,
          total: 2,
          completed: 2,
          failed: 0,
          current_index: 1,
          current_file: '',
          current_progress: 100,
          media_type: 'image',
          results: [
            { name: 'a.png', path: 'inputs/a.png', status: 'completed', output_path: 'outputs/a.png', retry_count: 0 },
            { name: 'b.png', path: 'inputs/b.png', status: 'completed', output_path: 'outputs/b.png', retry_count: 0 },
          ],
        },
      };
      await page.route('**/api/restore/batch/**', async (route) => {
        const url = route.request().url();
        if (route.request().method() === 'GET' && url.includes('/progress')) {
          await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(completedProgress) });
          return;
        }
        if (url.includes('/asset/')) {
          // 1x1 透明 PNG，够 <img> 触发 load 而不报错
          const png = Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
            'base64',
          );
          await route.fulfill({ status: 200, contentType: 'image/png', body: png });
          return;
        }
        await route.continue();
      });

      await imagePage.switchToBatchMode();
      await imagePage.folderPath.fill('C:\\Users\\test\\Images');
      await imagePage.btnScanFolder.click();
      await expect(imagePage.folderScanResults).toContainText(/\d+/, { timeout: 10000 });
      await imagePage.btnStartBatch.click();
      await imagePage.confirmAction.click();

      const results = page.locator('#batchResults');
      await expect(results).toBeVisible({ timeout: 15000 });
      const cards = page.locator('#batchResultsGrid .sv2-batch-result');
      await expect(cards).toHaveCount(2);

      const thumbSrc = await page.locator('#batchResultsGrid img').first().getAttribute('src');
      expect(thumbSrc).toContain('/api/restore/batch/batch-d6/asset/0?kind=output');

      // 点「对比」→ 浮层打开，左原始 / 右产物两个源都指向批量素材端点
      await page.locator('#batchResultsGrid .btn-batch-compare').first().click();
      const dialog = page.locator('#batchCompare');
      await expect(dialog).toHaveClass(/is-open/);
      expect(await page.locator('#batchCompareBeforePane img').getAttribute('src')).toContain('kind=input');
      expect(await page.locator('#batchCompareAfterPane img').getAttribute('src')).toContain('kind=output');

      // ESC 关闭并清掉两 pane 的 DOM（避免残留视频继续解码）
      await page.keyboard.press('Escape');
      await expect(dialog).not.toHaveClass(/is-open/);
      await expect(page.locator('#batchCompareBeforePane img')).toHaveCount(0);
    });
  });

  // ============================================================
  // Folder scan
  // ============================================================

  test.describe('Folder scan', () => {
    test('entering folder path and clicking scan shows scan result', async ({ page }) => {
      await mockScanFolderSuccess(page);

      await imagePage.switchToBatchMode();
      await imagePage.folderPath.fill('C:\\Users\\test\\Images');
      await imagePage.btnScanFolder.click();

      const resultText = await imagePage.folderScanResults.textContent();
      expect(resultText!.length).toBeGreaterThan(0);
    });

    test('scan result shows the number of images found', async ({ page }) => {
      await mockScanFolderSuccess(page);

      await imagePage.switchToBatchMode();
      await imagePage.folderPath.fill('C:\\Users\\test\\Images');
      await imagePage.btnScanFolder.click();

      // Use expect auto-retry: the scan is async and shows a "Scanning..." placeholder first
      await expect(imagePage.folderScanResults).toContainText(/\d+/, { timeout: 10000 });
    });
  });

  // ============================================================
  // Negative: Model not loaded (503)
  // ============================================================

  test.describe('Negative: Model not loaded (503)', () => {
    test('starting restore when model is not loaded shows error toast', async ({ page }) => {
      await mock503ModelNotLoaded(page, '**/api/restore**');

      await imagePage.uploadImage(IMAGE_FILES.jpeg);
      await imagePage.btnStartRestore.click();

      // Wait for an error toast to appear. Do not silently swallow failures
      // with double-catch — if no toast appears, the test should fail with a
      // clear message pointing to the missing error feedback.
      const toast = page.locator('#toastContainer .sv-toast.toast-error');
      await expect(toast.first()).toBeVisible({ timeout: 10000 });
    });
  });

  // ============================================================
  // Negative: No file or folder selected
  // ============================================================

  test.describe('Negative: No file or folder selected', () => {
    test('clicking start without selecting a file or folder shows warning', async ({ page }) => {
      const isButtonDisabled = await imagePage.btnStartRestore.isDisabled().catch(() => false);

      if (isButtonDisabled) {
        expect(isButtonDisabled).toBe(true);
      } else {
        await imagePage.btnStartRestore.click();
        const warningToast = await waitForToast(page, undefined, 5000).catch(() => null);
        expect(warningToast).not.toBeNull();
      }
    });
  });

  // ============================================================
  // Upload size pre-check (D1)
  // ============================================================

  test.describe('Upload size pre-check', () => {
    test('oversized file is rejected before any upload request', async ({ page }) => {
      // 上限以 config.yaml 的 runtime.security.max_upload_image_mb（默认 50MB）为准：
      // 直接造一个 51MB 的图片，断言前端在上传前就拦下，且不发 POST /api/restore。
      // Playwright 限制 setInputFiles 的 buffer ≤50MB，故先落盘再传路径。
      let uploadRequests = 0;
      page.on('request', (req) => {
        if (req.method() === 'POST' && req.url().includes('/api/restore')) uploadRequests += 1;
      });

      const bigPath = path.join(os.tmpdir(), `sv2-oversized-${Date.now()}.png`);
      fs.writeFileSync(bigPath, Buffer.alloc(51 * 1024 * 1024));
      try {
        await imagePage.fileInput.setInputFiles(bigPath);
        await imagePage.btnStartRestore.click();

        const expected = await page.evaluate(() => {
          const tpl = (window.__I18N__ || {})['restore.file_too_large'];
          return typeof tpl === 'string' ? tpl.replace('{size}', '50') : '';
        });
        expect(expected, 'restore.file_too_large 必须已本地化').not.toBe('');
        expect(expected).not.toBe('restore.file_too_large');

        await expect(page.locator('#toastContainer .sv-toast').first()).toContainText(expected, { timeout: 10000 });
        expect(uploadRequests, '超限文件不应发起上传请求').toBe(0);
      } finally {
        try {
          fs.unlinkSync(bigPath);
        } catch {
          /* 临时文件清理失败不影响断言结果 */
        }
      }
    });
  });

  // ============================================================
  // VRAM preflight (F4)
  // ============================================================
  test.describe('VRAM preflight', () => {
    async function mockHighRiskRecommend(page: import('@playwright/test').Page): Promise<void> {
      await page.route('**/api/system/gpu/recommend-params**', async (route) => {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({
            success: true,
            data: {
              precision: 'fp8',
              enable_blockswap: true,
              blocks_to_swap: 12,
              tile_size: 256,
              vram_tile_overlap: 32,
              estimated_vram_gb: 14.2,
              available_vram_gb: 10.8,
              risk: 'high',
              warning: '',
            },
          }),
        });
      });
    }

    test('high risk shows confirm dialog and keep-current still submits', async ({ page }) => {
      await mockHighRiskRecommend(page);
      let submissions = 0;
      page.on('request', (req) => {
        if (req.method() === 'POST' && req.url().endsWith('/api/restore')) submissions += 1;
      });

      await imagePage.uploadImage(IMAGE_FILES.jpeg);
      await startRestoreButton(page).click();

      const dialog = page.locator('.sv-modal-overlay.show');
      await expect(dialog).toBeVisible({ timeout: 10000 });
      const expectedTitle = await page.evaluate(() => (window.__I18N__ || {})['restore.vram_preflight_title']);
      await expect(dialog.locator('h3')).toHaveText(expectedTitle);
      // 正文数字格式化到 1 位小数（不出现浮点长尾）
      await expect(dialog.locator('.sv-dialog-message')).toContainText('14.2');

      await dialog.locator('.sv-modal-footer [data-dialog-cancel]').click();
      await expect.poll(() => submissions, { timeout: 10000 }).toBe(1);
    });

    test('high risk apply-recommendation applies recommendation and submits', async ({ page }) => {
      await mockHighRiskRecommend(page);
      let submissions = 0;
      page.on('request', (req) => {
        if (req.method() === 'POST' && req.url().endsWith('/api/restore')) submissions += 1;
      });
      await page.evaluate(() => {
        (window as unknown as { __applyRecommendClicked?: boolean }).__applyRecommendClicked = false;
        document.getElementById('btnApplyRecommend')?.addEventListener('click', () => {
          (window as unknown as { __applyRecommendClicked?: boolean }).__applyRecommendClicked = true;
        });
      });

      await imagePage.uploadImage(IMAGE_FILES.jpeg);
      await startRestoreButton(page).click();

      const dialog = page.locator('.sv-modal-overlay.show');
      await expect(dialog).toBeVisible({ timeout: 10000 });
      await dialog.locator('[data-dialog-ok]').click();

      await expect
        .poll(
          () => page.evaluate(() => (window as unknown as { __applyRecommendClicked?: boolean }).__applyRecommendClicked),
          { timeout: 5000 },
        )
        .toBe(true);
      await expect.poll(() => submissions, { timeout: 10000 }).toBe(1);
    });
  });

  // ============================================================
  // Narrow viewport primary CTA (B15)
  // ============================================================

  test.describe('Narrow viewport primary CTA', () => {
    for (const size of [
      { label: 'tablet', width: 768, height: 1024 },
      { label: 'mobile', width: 375, height: 812 },
    ]) {
      test(`${size.label}: start is reachable without opening the params drawer`, async ({ page }) => {
        await page.setViewportSize({ width: size.width, height: size.height });
        // 断点变化会把参数侧栏收成抽屉（applyViewportDefault）。
        // 不要在 setViewportSize 后手动点 #btnToggleParams：isVisible 检查与 click 之间
        // 响应式布局重算会让按钮隐藏（WebKit 实测 30s 超时）；用自动重试断言等断点类就位。
        await expect(page.locator('#sv2Body')).toHaveClass(/sv2-sb-collapsed/);
        await expect(page.locator('#btnRestoreSidebar')).toBeVisible();

        let submissions = 0;
        page.on('request', (req) => {
          if (req.method() === 'POST' && req.url().includes('/api/restore')) submissions += 1;
        });

        await imagePage.uploadImage(IMAGE_FILES.jpeg);

        const cta = page.locator('#canvasPrimaryCta');
        const ctaBtn = page.locator('#btnStartRestoreCta');
        await expect(cta).toBeVisible();
        await expect(ctaBtn).toBeEnabled();

        // 不展开抽屉即可提交（选完文件 → 直接点画布区主 CTA）
        await ctaBtn.click();
        await expect.poll(() => submissions, { timeout: 10000 }).toBe(1);
        // 提交全程抽屉保持收起，证明「展开抽屉」不再是必经路径
        await expect(page.locator('#sv2Body')).toHaveClass(/sv2-sb-collapsed/);
      });
    }
  });

  // ============================================================
  // Parameter configuration
  // ============================================================

  test.describe('Parameter configuration', () => {
    // 与 video-restore 同款防护：页面初始化异步拉取偏好快照（/api/ui/restore-preferences，
    // 空则回退 /api/ui/preferences）回填表单，与用例的 fill/selectOption 竞态
    // （firefox 实测 color correction 回填后 toHaveValue 偶发失败）。
    // mock 后必须重新导航：外层 beforeEach 的 goto 早于本 mock 注册，
    // 首个文档的初始化 fetch 已用真实后端偏好回填。
    const emptyPrefs = {
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ code: 0, success: true, data: {} }),
    };
    test.beforeEach(async ({ page }) => {
      await page.route('**/api/ui/restore-preferences*', (route) => route.fulfill(emptyPrefs));
      await page.route('**/api/ui/preferences*', (route) => route.fulfill(emptyPrefs));
      await imagePage.goto();
      // 本组用例都要操作侧栏参数控件，先展开抽屉（桌面宽度下是 no-op）
      await openParamsDrawerIfCollapsed(page);
    });

    test('changing DiT model updates the select value', async ({ page }) => {
      await imagePage.ditModel.selectOption('3b_fp8');
      await expect(imagePage.ditModel).toHaveValue('3b_fp8');
    });

    test('changing VAE model updates the select value', async ({ page }) => {
      await imagePage.expandAdvanced();
      await imagePage.vaeModel.selectOption('ema_vae_fp8');
      await expect(imagePage.vaeModel).toHaveValue('ema_vae_fp8');
    });

    test('changing VAE decode tile size updates the input value', async ({ page }) => {
      await imagePage.expandAdvanced();
      // 两倍模式默认勾选会禁用 tile 参数，先关闭
      await page.evaluate(() => {
        const toggle = document.getElementById('doubleResToggle') as HTMLInputElement;
        if (toggle && toggle.checked) {
          toggle.checked = false;
          toggle.dispatchEvent(new Event('change', { bubbles: true }));
        }
      });
      await imagePage.decodeTileSize.fill('256');
      await expect(imagePage.decodeTileSize).toHaveValue('256');
    });

    test('changing VAE encode tile overlap updates the input value', async ({ page }) => {
      await imagePage.expandAdvanced();
      // 两倍模式默认勾选会禁用 tile 参数，先关闭
      await page.evaluate(() => {
        const toggle = document.getElementById('doubleResToggle') as HTMLInputElement;
        if (toggle && toggle.checked) {
          toggle.checked = false;
          toggle.dispatchEvent(new Event('change', { bubbles: true }));
        }
      });
      await imagePage.encodeTileOverlap.fill('32');
      await expect(imagePage.encodeTileOverlap).toHaveValue('32');
    });

    test('changing upscale resolution updates the input value', async ({ page }) => {
      // 两倍模式默认勾选会禁用分辨率输入，先关闭
      await page.evaluate(() => {
      const toggle = document.getElementById('doubleResToggle') as HTMLInputElement;
      if (toggle && toggle.checked) {
        toggle.checked = false;
        toggle.dispatchEvent(new Event('change', { bubbles: true }));
      }
    });
      await imagePage.resolution.fill('3840');
      await expect(imagePage.resolution).toHaveValue('3840');
    });

    test('changing max resolution updates the input value', async ({ page }) => {
      await imagePage.expandAdvanced();
      await imagePage.maxResolution.fill('2048');
      await expect(imagePage.maxResolution).toHaveValue('2048');
    });

    test('changing blocks to swap updates the input value', async ({ page }) => {
      await imagePage.expandAdvanced();
      await imagePage.blocksToSwap.fill('16');
      await expect(imagePage.blocksToSwap).toHaveValue('16');
    });

    test('changing batch size updates the input value', async ({ page }) => {
      await imagePage.expandAdvanced();
      await imagePage.batchSize.fill('4');
      await expect(imagePage.batchSize).toHaveValue('4');
    });

    test('changing color correction select updates the value', async ({ page }) => {
      await imagePage.expandAdvanced();
      const initialValue = await imagePage.colorCorrection.inputValue();
      const newValue = initialValue === 'lab' ? 'none' : 'lab';
      await imagePage.colorCorrection.selectOption(newValue);
      await expect(imagePage.colorCorrection).toHaveValue(newValue);
    });

    test('advanced toggle expands and collapses the advanced params', async ({ page }) => {
      await expect(imagePage.advParams).toBeHidden();
      await imagePage.advToggle.click();
      await expect(imagePage.advParams).toBeVisible();
      // 展开会触发 restore.html:1979 的 smooth scrollIntoView，而容器高度同时在跑
      // style.css:5090 的 max-height 0.35s 过渡 —— 入口控件会持续位移约 600ms。
      // 不等它停下来就点收起，CI 高负载下点击会落在过期坐标上（CI run #162 即如此：
      // 之后 15s 内 class 一直是 "sv-advanced-params open"）。这是前置条件，不是重试。
      await waitForGeometryStable(imagePage.advToggle);
      await imagePage.advToggle.click();
      await expect(imagePage.advParams).toBeHidden();
    });
  });

  // ============================================================
  // Image preview
  // ============================================================

  test.describe('Image preview', () => {
    test('uploading an image shows a preview', async ({ page }) => {
      await imagePage.uploadImage(IMAGE_FILES.jpeg);
      await expect(imagePage.imagePreview).toBeVisible();
    });

    test('uploading a PNG image shows a preview', async ({ page }) => {
      await imagePage.uploadImage(IMAGE_FILES.png);
      await expect(imagePage.imagePreview).toBeVisible();
    });

    test('uploading a WebP image shows a preview', async ({ page }) => {
      await imagePage.uploadImage(IMAGE_FILES.webp);
      await expect(imagePage.imagePreview).toBeVisible();
    });

    test('file info displays the uploaded filename', async ({ page }) => {
      await imagePage.uploadImage(IMAGE_FILES.jpeg);
      const fileInfoText = await imagePage.fileInfo.textContent();
      expect(fileInfoText).toBeTruthy();
      expect(fileInfoText!.length).toBeGreaterThan(0);
    });

    test('clear image button hides the preview', async ({ page }) => {
      await imagePage.uploadImage(IMAGE_FILES.jpeg);
      await expect(imagePage.imagePreview).toBeVisible();
      await imagePage.btnClearImage.click();
      await expect(imagePage.imagePreview).toBeHidden();
    });
  });
});
