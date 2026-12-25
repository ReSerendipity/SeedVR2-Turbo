/* SeedVR2 工作台页面脚本（C4：由 templates/restore.html 内联脚本原样外置，支持 ?v= immutable 缓存） */
document.addEventListener('DOMContentLoaded', () => {
    const I = window.__I18N__ || {};

    // E1：i18n 取词统一走 core/i18n（SeedVR2.t）；I 保留给下方动态状态键直接查表
    const tr = (key) => SeedVR2.t(key);
    const els = {
        uploadZone: document.getElementById('restoreUploadZone'),
        fileInput: document.getElementById('restoreFileInput'),
        fileInfo: document.getElementById('restoreFileInfo'),
        imagePreviewContainer: document.getElementById('imagePreviewContainer'),
        imagePreview: document.getElementById('imagePreview'),
        folderPath: document.getElementById('folderPath'),
        btnBrowseFolder: document.getElementById('btnBrowseFolder'),
        btnScanFolder: document.getElementById('btnScanFolder'),
        scanResults: document.getElementById('folderScanResults'),
        progressCard: document.getElementById('progressCard'),
        resultCard: document.getElementById('resultCard'),
        resultVideo: document.getElementById('resultVideo'),
        compareCard: document.getElementById('compareCard'),
        btnDownload: document.getElementById('btnDownload'),
        btnRestoreAgain: document.getElementById('btnRestoreAgain'),
        btnStartRestore: document.getElementById('btnStartRestore'),
        btnStartBatch: document.getElementById('btnStartBatch'),
        btnResetRestore: document.getElementById('btnResetRestore'),
        btnCancelRestore: document.getElementById('btnCancelRestore'),
        btnCancelBatch: document.getElementById('btnCancelBatch'),
        btnRetryBatch: document.getElementById('btnRetryBatch'),
        batchProgressBar: document.getElementById('batchProgressBar'),
        batchProgressText: document.getElementById('batchProgressText'),
        batchPercentText: document.getElementById('batchPercentText'),
        batchCompleted: document.getElementById('batchCompleted'),
        batchFailed: document.getElementById('batchFailed'),
        batchStatus: document.getElementById('batchStatus'),
        batchProgressCard: document.getElementById('batchProgressCard'),
        batchCurrentFile: document.getElementById('batchCurrentFile'),
        batchEta: document.getElementById('batchEta'),
        batchResults: document.getElementById('batchResults'),
        batchResultsGrid: document.getElementById('batchResultsGrid'),
        batchCompare: document.getElementById('batchCompare'),
        batchCompareTitle: document.getElementById('batchCompareTitle'),
        batchCompareBefore: document.getElementById('batchCompareBeforePane'),
        batchCompareAfter: document.getElementById('batchCompareAfterPane'),
        advToggle: document.getElementById('advToggle'),
        advParams: document.getElementById('advParams'),
    };

    let previewObjectUrl = null;
    // 桌面原生拖入大文件的路径来源（替代 0 字节占位 File，避免污染预览/提交）
    let externalPathFile = null;
    function clearExternalPathFile() {
        externalPathFile = null;
        try { window.__seedvr2DraggedMeta = null; } catch (e) {}
        const hidden = document.getElementById('draggedFilePath');
        if (hidden) hidden.remove();
    }
    window.addEventListener('sv:external-file-ready', (e) => {
        const d = (e && e.detail) || {};
        if (!d.path) return;
        const name = d.name || String(d.path).split(/[\\/]/).pop() || 'dropped';
        const size = Number(d.size) || 0;
        externalPathFile = { path: d.path, size, name, type: d.type || 'application/octet-stream' };
        if (els.fileInput) els.fileInput.value = '';
        if (previewObjectUrl) { URL.revokeObjectURL(previewObjectUrl); previewObjectUrl = null; }
        const isVideo = externalPathFile.type.startsWith('video/');
        if (els.fileInfo) {
            SvVisibility.show(els.fileInfo, 'flex');
            els.fileInfo.innerHTML = `
                <div class="sv-fileinfo-main">
                    <i class="bi ${isVideo ? 'bi-film' : 'bi-image'}"></i>
                    <span class="sv-fileinfo-name" title="${SeedVR2.escapeHtml(d.path)}">${SeedVR2.escapeHtml(name)}</span>
                    <span class="sv-fileinfo-size">${SeedVR2.formatFileSize(size)}</span>
                    <span class="sv-fileinfo-duration" id="fileDuration"></span>
                </div>
                <button type="button" class="sv-btn sv-btn-outline sv-btn-xs" id="btnChangeFile">
                    <i class="bi bi-arrow-repeat"></i> ${tr('restore.change_file')}
                </button>`;
            const btnChange = document.getElementById('btnChangeFile');
            if (btnChange) btnChange.addEventListener('click', (ev) => { ev.stopPropagation(); clearExternalPathFile(); updateStartButton(); els.fileInput.click(); });
        }
        SvVisibility.hide(els.imagePreview);
        const wg = document.getElementById('workflowGuide');
        if (wg) SvVisibility.hide(wg);
        updateStartButton();
    });
    let scannedFiles = [];
    // 批量进度轮询（D2）：self-scheduling setTimeout 句柄 + 连续失败计数
    let batchInterval = null;
    let batchPollErrors = 0;
    const BATCH_POLL_BASE_MS = 2000;
    const BATCH_POLL_MAX_MS = 15000;
    const BATCH_POLL_MAX_ERRORS = 5;
    let currentBatchId = null;
    // 批量结果的媒体类型（D6：image | video），决定对比浮层用 <img> 还是 <video>
    let batchResultMediaType = 'image';
    var currentTaskId = null;
    let gpuAvailable = null;
    let batchStartTime = null;
    // 当前工作台模式（single / batch）——驱动侧栏主按钮的标签与动作分派
    let workMode = 'single';

    // ===== 并发护栏（P0-4）：任务进行中禁止重复提交 =====
    // 单任务由 app.js 的 SSE 生命周期广播事件；批量由本页轮询维护
    let taskRunning = false;
    let batchRunning = false;
    // 同步占用上传/预检/批量 POST 在途锁（补齐 SSE 启动前或批量响应前护栏为空的窗口）
    let isSubmitting = false;
    function makeIdempotencyKey() {
        try { if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID(); } catch (e) {}
        return 'idem-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10);
    }
    const isTaskBusy = () => isSubmitting || taskRunning || batchRunning ||
        (typeof SeedVR2 !== 'undefined' && SeedVR2.isRestoreTaskActive && SeedVR2.isRestoreTaskActive());
    document.addEventListener('sv:restore-task-start', () => { taskRunning = true; updateStartButton(); });
    document.addEventListener('sv:restore-task-end', () => { taskRunning = false; updateStartButton(); });

    // 同步 window.currentTaskId（由 app.js 设置）
    Object.defineProperty(window, 'currentTaskId', {
        get: function() { return currentTaskId; },
        set: function(v) { currentTaskId = v; },
        configurable: true
    });

    // ===== 分辨率 / 两倍模式 管理 =====
    /** @type {number|null} 最近一次两倍模式自动算出的分辨率（字符串形式的数值），用来检测用户是否手动改动 */
    let _resolutionLastAutoValue = null;
    /** @type {string} 最近一次自动设置的依据（如 "1024×768"） */
    let _resolutionLastSource = '';
    let lastMediaDims = null;
    let lastRecommendation = null;

    /**
     * 根据两倍模式状态，同步更新输入框边框高亮、禁用状态与底部提示文字
     * @param {Object} meta  可选字段说明：
     *     meta.width     {number} 图片宽度
     *     meta.height    {number} 图片高度
     *     meta.shortEdge {number} 短边长度（不传则用 width/height 自动取 min）
     */
    function syncResolutionUI(meta) {
        const toggle = /** @type {HTMLInputElement} */ (document.getElementById('doubleResToggle'));
        const input = /** @type {HTMLInputElement} */ (document.getElementById('resolution'));
        const hint = document.getElementById('resolutionHint');
        if (!toggle || !input || !hint) return;

        const autoOn = toggle.checked;
        input.classList.toggle('double-res-active', autoOn);
        // 两倍模式仅作为"自动填充"开关：分辨率与四个 VAE tile 输入框始终可手动编辑，
        // 手动修改分辨率会自动退出两倍模式（见 bindResolutionEvents 的 input 监听）

        if (autoOn && meta && typeof meta.width === 'number' && typeof meta.height === 'number') {
            const shortEdge = meta.shortEdge != null ? meta.shortEdge : Math.min(meta.width, meta.height);
            const target = shortEdge * 2;
            hint.classList.add('is-auto');
            hint.textContent =
                tr('status.double_res_applied')
                    .replace('{w}', String(meta.width))
                    .replace('{h}', String(meta.height))
                    .replace('{s}', String(shortEdge))
                    .replace('{v}', String(target));
        } else if (autoOn) {
            hint.classList.add('is-auto');
            hint.textContent = tr('status.double_res_hint_default');
        } else {
            hint.classList.remove('is-auto');
            hint.textContent = tr('status.manual_res_hint');
        }
    }

    /**
     * 读取图片真实宽高，若两倍模式开启则自动设置分辨率 = 较短边 × 2
     * @param {File} file
     * @returns {Promise<Object|null>} 解析成功返回 {width,height,shortEdge,resolution}，失败返回 null
     */
    function autoSetResolutionFromImage(file) {
        return new Promise((resolve) => {
            const toggle = /** @type {HTMLInputElement} */ (document.getElementById('doubleResToggle'));
            const input = /** @type {HTMLInputElement} */ (document.getElementById('resolution'));
            if (!toggle || !input) { resolve(null); return; }

            const cleanResolve = (result) => {
                // 防止回调未清理导致内存小泄漏，此处不强制 cleanup
                resolve(result);
            };

            const img = new Image();
            img.onload = () => {
                const w = img.naturalWidth;
                const h = img.naturalHeight;
                if (w <= 0 || h <= 0) { syncResolutionUI({}); cleanResolve(null); return; }
                const shortEdge = Math.min(w, h);
                const target = shortEdge * 2;
                _resolutionLastSource = `${w}×${h}`;
                lastMediaDims = { width: w, height: h };
                if (toggle.checked) {
                    // 分辨率: short_edge × 2
                    input.value = String(target);
                    _resolutionLastAutoValue = target;
                    // 四个 tile 参数与短边分辨率联动：
                    // tile_size = short_edge × 100%
                    // tile_overlap = short_edge × 50%  →  天然满足 size = 2 × overlap
                    const tileSize = Math.round(shortEdge);
                    const tileOverlap = Math.round(shortEdge * 0.5);
                    const ets = document.getElementById('encodeTileSize');
                    const dts = document.getElementById('decodeTileSize');
                    const eto = document.getElementById('encodeTileOverlap');
                    const dto = document.getElementById('decodeTileOverlap');
                    if (ets) ets.value = String(tileSize);
                    if (dts) dts.value = String(tileSize);
                    if (eto) eto.value = String(tileOverlap);
                    if (dto) dto.value = String(tileOverlap);
                }
                syncResolutionUI({ width: w, height: h, shortEdge });
                cleanResolve({ width: w, height: h, shortEdge, resolution: target });
            };
            img.onerror = () => {
                syncResolutionUI({});
                cleanResolve(null);
            };

            // 优先使用已创建的预览 objectUrl（如果已存在则复用，避免重复解码）
            try {
                if (previewObjectUrl) {
                    img.src = previewObjectUrl;
                } else {
                    img.src = URL.createObjectURL(file);
                }
            } catch (e) {
                syncResolutionUI({});
                cleanResolve(null);
            }
        });
    }

    /**
     * 读取视频真实宽高，若两倍模式开启则自动设置分辨率 = 较短边 × 2
     * @param {File} file
     * @returns {Promise<Object|null>} 解析成功返回 {width,height,shortEdge,resolution}，失败返回 null
     */
    function autoSetResolutionFromVideo(file) {
        return new Promise((resolve) => {
            const toggle = /** @type {HTMLInputElement} */ (document.getElementById('doubleResToggle'));
            const input = /** @type {HTMLInputElement} */ (document.getElementById('resolution'));
            if (!toggle || !input) { resolve(null); return; }

            const cleanResolve = (result) => resolve(result);
            let done = false;

            const video = document.createElement('video');
            video.preload = 'metadata';
            video.muted = true;

            const applyDims = () => {
                const w = video.videoWidth;
                const h = video.videoHeight;
                // 部分浏览器 loadedmetadata 阶段宽高仍为 0，等待 loadeddata 再取
                if (w <= 0 || h <= 0) return;
                if (done) return;
                done = true;
                URL.revokeObjectURL(video.src);
                const shortEdge = Math.min(w, h);
                const target = shortEdge * 2;
                _resolutionLastSource = `${w}×${h}`;
                lastMediaDims = { width: w, height: h };
                if (toggle.checked) {
                    // 分辨率: short_edge × 2
                    input.value = String(target);
                    _resolutionLastAutoValue = target;
                    // 四个 tile 参数与短边分辨率联动：
                    // tile_size = short_edge × 100%
                    // tile_overlap = short_edge × 50%  →  天然满足 size = 2 × overlap
                    const tileSize = Math.round(shortEdge);
                    const tileOverlap = Math.round(shortEdge * 0.5);
                    const ets = document.getElementById('encodeTileSize');
                    const dts = document.getElementById('decodeTileSize');
                    const eto = document.getElementById('encodeTileOverlap');
                    const dto = document.getElementById('decodeTileOverlap');
                    if (ets) ets.value = String(tileSize);
                    if (dts) dts.value = String(tileSize);
                    if (eto) eto.value = String(tileOverlap);
                    if (dto) dto.value = String(tileOverlap);
                }
                syncResolutionUI({ width: w, height: h, shortEdge });
                cleanResolve({ width: w, height: h, shortEdge, resolution: target });
            };
            video.onloadedmetadata = applyDims;
            video.onloadeddata = applyDims;
            video.onerror = () => {
                if (done) return;
                done = true;
                URL.revokeObjectURL(video.src);
                syncResolutionUI({});
                cleanResolve(null);
            };
            // 安全兜底：最多等 8s，避免不可解码视频永远不触发事件导致 promise 悬挂
            setTimeout(() => {
                if (!done) {
                    done = true;
                    URL.revokeObjectURL(video.src);
                    syncResolutionUI({});
                    cleanResolve(null);
                }
            }, 8000);

            // 用 file 新建独立 objectURL，避免复用 previewObjectUrl（它会被时长检测的
            // tempVideo 提前 revokeObjectURL 撤销，导致无法读取视频宽高）
            let srcUrl = null;
            try {
                srcUrl = URL.createObjectURL(file);
                video.src = srcUrl;
            } catch (e) {
                if (srcUrl) URL.revokeObjectURL(srcUrl);
                syncResolutionUI({});
                cleanResolve(null);
            }
        });
    }

    /** 重置分辨率开关和提示到页面初始状态 */
    function resetResolutionState() {
        const toggle = /** @type {HTMLInputElement} */ (document.getElementById('doubleResToggle'));
        const input = /** @type {HTMLInputElement} */ (document.getElementById('resolution'));
        if (toggle) toggle.checked = true;
        if (input) input.value = input.getAttribute('value') || '960'; // 回到 HTML 默认值
        // 四个 tile 参数同时回到初始 HTML 默认值
        const tileDefaults = [
            ['encodeTileSize', '1024'],
            ['encodeTileOverlap', '512'],
            ['decodeTileSize', '1024'],
            ['decodeTileOverlap', '512'],
        ];
        tileDefaults.forEach(([id, def]) => {
            const el = document.getElementById(id);
            if (el) el.value = el.getAttribute('value') || def;
        });
        _resolutionLastAutoValue = null;
        _resolutionLastSource = '';
        syncResolutionUI({});
    }

    // 降级模式检查：无 NVIDIA GPU 时禁用推理功能
    async function checkGpuAvailability() {
        try {
            const controller = new AbortController();
            const timeoutId = setTimeout(() => {
                controller.abort();
                gpuAvailable = 'timeout';
                updateStartButton();
                const heroStatusText = document.getElementById('heroStatusText');
                if (heroStatusText) heroStatusText.textContent = tr('restore.gpu_detect_timeout');
            }, 5000);
            const health = await SeedVR2.api.get('/api/system/health', { signal: controller.signal });
            clearTimeout(timeoutId);

            if (health.gpu && health.gpu.is_gpu_available) {
                gpuAvailable = true;
                const heroStatusText = document.getElementById('heroStatusText');
                if (heroStatusText) heroStatusText.textContent = health.gpu.device_name || tr('restore.gpu_available');
            } else {
                gpuAvailable = false;
                // B3：修复页没有 .sv-page-head / #heroStatusText（原实现挂载点不存在，警告永不显示），
                // 改挂到工作台页头（缺失时回退到画布舞台），保证无 GPU 用户拿到可行动指引。
                const pageHeader = document.querySelector('.sv2-header') || document.getElementById('previewArea');
                if (pageHeader && !pageHeader.querySelector('.sv-alert-gpu')) {
                    const warning = document.createElement('div');
                    warning.className = 'sv-alert sv-alert-warning sv-mt-2 sv-alert-gpu sv-alert-collapsible';
                    warning.innerHTML = '<button type="button" class="sv-alert-collapse" aria-label="' + tr('common.collapse') + '"><i class="bi bi-chevron-up"></i></button>' +
                        '<div class="sv-alert-icon"><i class="bi bi-exclamation-triangle-fill"></i></div>' +
                        '<div class="sv-alert-content sv-alert-collapsed-content">' +
                        '<strong>' + tr('restore.gpu_warning_title') + '</strong>' +
                        '<div class="sv-alert-detail">' +
                        '<p>' + tr('restore.gpu_warning_detail') + '</p>' +
                        '<p class="sv-alert-hint">' + tr('restore.gpu_warning_hint') + '</p>' +
                        '</div>' +
                        '</div>' +
                        '<div class="sv-alert-actions">' +
                        '<button type="button" class="sv-btn sv-btn-outline sv-btn-sm" id="btnGpuHelp"><i class="bi bi-question-circle"></i> ' + tr('restore.gpu_help') + '</button>' +
                        '<button type="button" class="sv-btn sv-btn-secondary sv-btn-sm" id="btnRetryGpu"><i class="bi bi-arrow-clockwise"></i> ' + tr('restore.gpu_retry') + '</button>' +
                        '</div>';
                    pageHeader.appendChild(warning);

                    const collapseBtn = warning.querySelector('.sv-alert-collapse');
                    const detailEl = warning.querySelector('.sv-alert-detail');
                    const actionsEl = warning.querySelector('.sv-alert-actions');
                    if (collapseBtn) {
                        collapseBtn.addEventListener('click', () => {
                            warning.classList.toggle('sv-alert-collapsed');
                            const isCollapsed = warning.classList.contains('sv-alert-collapsed');
                            collapseBtn.innerHTML = isCollapsed ? '<i class="bi bi-chevron-down"></i>' : '<i class="bi bi-chevron-up"></i>';
                            if (detailEl) SvVisibility.set(detailEl, !isCollapsed);
                            if (actionsEl) SvVisibility.set(actionsEl, !isCollapsed);
                        });
                    }

                    const btnRetry = warning.querySelector('#btnRetryGpu');
                    if (btnRetry) {
                        btnRetry.addEventListener('click', async () => {
                            btnRetry.disabled = true;
                            btnRetry.innerHTML = '<i class="bi bi-arrow-repeat"></i> ' + tr('restore.gpu_detecting');
                            try {
                                const h = await SeedVR2.api.get('/api/system/health');
                                if (h.gpu && h.gpu.is_gpu_available) {
                                    location.reload();
                                } else {
                                    SeedVR2.toast(tr('restore.gpu_not_found'), 'warning');
                                    btnRetry.disabled = false;
                                    btnRetry.innerHTML = '<i class="bi bi-arrow-clockwise"></i> ' + tr('restore.gpu_retry');
                                }
                            } catch (e) {
                                SeedVR2.toast(tr('restore.gpu_retry_failed'), 'error');
                                btnRetry.disabled = false;
                                btnRetry.innerHTML = '<i class="bi bi-arrow-clockwise"></i> ' + tr('restore.gpu_retry');
                            }
                        });
                    }

                    // F5：无 GPU 场景的「帮助」按钮给出可行动指引（原来只有按钮没有绑定，点了无反应）
                    const btnHelp = warning.querySelector('#btnGpuHelp');
                    if (btnHelp) {
                        btnHelp.addEventListener('click', () => {
                            SeedVR2.confirmAsync(
                                tr('restore.gpu_warning_title'),
                                tr('restore.gpu_help_msg'),
                                { confirmLabel: tr('common.confirm'), cancelLabel: tr('common.close') }
                            );
                        });
                    }
                }
            }
            updateStartButton();
        } catch (e) {
            if (gpuAvailable === null) {
                console.warn('GPU 可用性检查失败:', e);
                gpuAvailable = 'timeout';
                const heroStatusText = document.getElementById('heroStatusText');
                if (heroStatusText) heroStatusText.textContent = tr('restore.gpu_detect_timeout');
                updateStartButton();
            }
        }
    }

    function updateStartButton() {
        const btn = els.btnStartRestore;
        const batchBtn = els.btnStartBatch;
        const ctaBtn = document.getElementById('btnStartRestoreCta');
        if (!btn) return;

        // 窄屏主 CTA 镜像侧栏主按钮的状态（文案/禁用/tooltip 单点同步，见 B15）
        const syncCta = () => {
            if (!ctaBtn) return;
            ctaBtn.innerHTML = btn.innerHTML;
            ctaBtn.title = btn.title;
            if (btn.hasAttribute('disabled')) {
                ctaBtn.setAttribute('disabled', '');
                ctaBtn.classList.add('is-disabled');
            } else {
                ctaBtn.removeAttribute('disabled');
                ctaBtn.classList.remove('is-disabled');
            }
        };

        // 并发护栏（P0-4）：任务进行中禁用提交入口，避免覆盖进行中任务的 SSE / 任务 ID
        if (isTaskBusy()) {
            const busyTip = tr('restore.task_running');
            btn.classList.add('is-disabled');
            btn.setAttribute('disabled', '');
            btn.title = busyTip;
            if (batchBtn) {
                batchBtn.classList.add('is-disabled');
                batchBtn.setAttribute('disabled', '');
                batchBtn.title = busyTip;
            }
            syncCta();
            return;
        }

        const hasFile = els.fileInput.files.length > 0 || !!externalPathFile;
        const isBatch = workMode === 'batch';

        btn.classList.remove('is-disabled');
        btn.removeAttribute('disabled');
        btn.title = isBatch
            ? (scannedFiles.length > 0 ? '' : tr('restore.please_scan_folder'))
            : (hasFile ? '' : tr('restore.please_select_file'));
        btn.innerHTML = isBatch
            ? '<i class="bi bi-collection"></i> ' + tr('restore.batch_from_folder')
            : '<i class="bi bi-play-fill"></i> ' + tr('restore.upload_and_restore');
        btn.classList.add('sv-btn-primary');

        if (batchBtn) {
            batchBtn.classList.remove('is-disabled');
            batchBtn.removeAttribute('disabled');
            batchBtn.title = '';
        }

        if (gpuAvailable === false) {
            btn.classList.add('is-disabled');
            btn.title = tr('restore.gpu_required');
            btn.innerHTML = '⚠️ ' + tr('restore.gpu_required');
            if (batchBtn) {
                batchBtn.classList.add('is-disabled');
                batchBtn.title = tr('restore.gpu_required');
            }
        } else if (gpuAvailable === 'timeout') {
            btn.classList.add('is-disabled');
            btn.title = tr('restore.gpu_timeout');
            btn.innerHTML = '⚠️ ' + tr('restore.gpu_timeout');
            if (batchBtn) {
                batchBtn.classList.add('is-disabled');
                batchBtn.title = tr('restore.gpu_timeout');
            }
        }
        syncCta();
    }

    function cancelRestore() {
        // 先等后端确认取消请求成功，再清理前端进度与释放并发护栏（失败保持跟踪并恢复取消按钮）
        function doCancel() {
            var savedTaskId = currentTaskId;
            var cancelBtn = els.btnCancelRestore;
            if (!savedTaskId) {
                SeedVR2.hideCard('progressCard');
                taskRunning = false;
                if (SeedVR2.releaseRestoreTaskGuard) SeedVR2.releaseRestoreTaskGuard();
                updateStartButton();
                SeedVR2.toast(tr('restore.task_cancelled'), 'info');
                return;
            }
            if (cancelBtn) cancelBtn.disabled = true;
            SeedVR2.api.post('/api/restore/' + encodeURIComponent(savedTaskId) + '/cancel', {}).then(function() {
                SeedVR2.hideCard('progressCard');
                currentTaskId = null;
                taskRunning = false;
                if (SeedVR2.releaseRestoreTaskGuard) SeedVR2.releaseRestoreTaskGuard();
                updateStartButton();
                try { localStorage.removeItem('sv_restore_session'); } catch(e) {}
                SeedVR2.toast(tr('restore.task_cancelled'), 'info');
            }).catch(function(err) {
                if (cancelBtn) cancelBtn.disabled = false;
                SeedVR2.toast(tr('restore.cancel_failed') + ': ' + (err && err.message ? err.message : err), 'warning', 8000);
            });
        }

        try {
            SeedVR2.confirm(
                tr('restore.cancel_task'),
                tr('restore.cancel_task_confirm'),
                doCancel
            );
        } catch (e) {
            // confirm dialog broken, proceed anyway
            console.warn('Confirm dialog failed:', e);
            doCancel();
        }
    }

    function cancelBatch() {
        function doCancelBatch() {
            var savedBatchId = currentBatchId;
            var savedTaskId = currentTaskId;
            var cancelBtn = els.btnCancelBatch || els.btnCancelRestore;
            var cancelUrl = savedBatchId
                ? '/api/restore/batch/' + encodeURIComponent(savedBatchId) + '/cancel'
                : (savedTaskId ? '/api/restore/' + encodeURIComponent(savedTaskId) + '/cancel' : null);
            if (!cancelUrl) {
                stopBatchPoll();
                SvVisibility.hide(els.batchProgressCard);
                clearBatchResults();
                batchRunning = false;
                taskRunning = false;
                updateStartButton();
                SeedVR2.toast(tr('restore.batch_task_cancelled'), 'info');
                return;
            }
            if (cancelBtn) cancelBtn.disabled = true;
            SeedVR2.api.post(cancelUrl, {}).then(function() {
                stopBatchPoll();
                SvVisibility.hide(els.batchProgressCard);
                clearBatchResults();
                currentTaskId = null;
                currentBatchId = null;
                batchRunning = false;
                taskRunning = false;
                if (SeedVR2.releaseRestoreTaskGuard) SeedVR2.releaseRestoreTaskGuard();
                updateStartButton();
                try { localStorage.removeItem('sv_restore_session'); } catch(e) {}
                SeedVR2.toast(tr('restore.batch_task_cancelled'), 'info');
            }).catch(function(err) {
                if (cancelBtn) cancelBtn.disabled = false;
                // 后端未确认取消：继续轮询以跟踪仍在运行的任务
                if (savedBatchId && !batchInterval && !batchEventSource) pollBatchProgress(savedBatchId);
                SeedVR2.toast(tr('restore.cancel_failed') + ': ' + (err && err.message ? err.message : err), 'warning', 8000);
            });
        }

        try {
            SeedVR2.confirm(
                tr('restore.cancel_batch_task'),
                tr('restore.cancel_batch_confirm'),
                doCancelBatch
            );
        } catch (e) {
            console.warn('Confirm dialog failed:', e);
            doCancelBatch();
        }
    }

    checkGpuAvailability();

    // GPU 状态定时刷新（§8.10）：降到 120s，且仅在页面可见且空闲（无单任务/批量任务在跑）时重测；
    // 任务进行中的显存/驱动状态由进度与终态事件驱动，不必高频轮询。
    let gpuRefreshInterval = setInterval(() => {
        if (document.visibilityState !== 'visible') return;
        if (isTaskBusy()) return;
        checkGpuAvailability();
    }, 120000);

    // 页面从后台切回时立即刷新GPU状态
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') {
            checkGpuAvailability();
        }
    });

    // 页面离开时清除定时器
    window.addEventListener('beforeunload', () => {
        if (gpuRefreshInterval) clearInterval(gpuRefreshInterval);
        stopBatchPoll();
    });

    // F2 首次引导「跟着做」：底部非阻塞停靠卡片 + 聚光环，统一 closeTour 出口（ESC/遮罩/按钮全走它）。
    (function initGuidedOnboarding() {
        const modal = document.getElementById('onboardingModal');
        const spot = document.getElementById('onboardingSpotlight');
        const skipBtn = document.getElementById('onboardingSkip');
        const nextBtn = document.getElementById('onboardingNext');
        const closeBtn = document.getElementById('onboardingClose');
        const stepsEl = document.getElementById('onboardingSteps');
        const descEl = document.getElementById('onboardingDesc');
        const dots = document.querySelectorAll('#onboardingProgress .sv-onb-dot');
        if (!modal) return;

        const STEPS = [
            { target: 'restoreUploadZone', fallback: 'restoreUploadZone', descKey: 'restore.onboarding_step1' },
            { target: 'paramsSidebar', fallback: 'btnToggleParams', descKey: 'restore.onboarding_step2' },
            { target: 'btnStartRestore', fallback: 'btnStartRestoreCta', descKey: 'restore.onboarding_step3' },
        ];
        let step = 0;
        let active = false;
        let rafId = 0;

        function hideSpotlight() {
            if (spot) SvVisibility.hide(spot);
            document.querySelectorAll('.sv-onb-highlight').forEach((el) => el.classList.remove('sv-onb-highlight'));
        }

        function resolveTarget(def) {
            const drawer = window.matchMedia('(max-width: 1100px)').matches;
            const primary = document.getElementById(def.target);
            const visible = primary && primary.getClientRects().length > 0 && primary.offsetWidth > 0;
            if (!visible || (drawer && def.fallback !== def.target)) {
                return document.getElementById(def.fallback) || primary;
            }
            return primary;
        }

        function paintSpotlight() {
            // 外部代码移除 .show（如测试清理）时自动收敛，绝不残留聚光
            if (!active || !modal.classList.contains('show')) {
                hideSpotlight();
                return;
            }
            const def = STEPS[step] || STEPS[0];
            const el = resolveTarget(def);
            if (!spot || !el) { hideSpotlight(); return; }
            const r = el.getBoundingClientRect();
            const pad = 6;
            spot.style.top = Math.max(0, r.top - pad) + 'px';
            spot.style.left = Math.max(0, r.left - pad) + 'px';
            spot.style.width = Math.max(0, r.width + pad * 2) + 'px';
            spot.style.height = Math.max(0, r.height + pad * 2) + 'px';
            SvVisibility.show(spot, 'block');
            document.querySelectorAll('.sv-onb-highlight').forEach((x) => x.classList.remove('sv-onb-highlight'));
            el.classList.add('sv-onb-highlight');
        }

        const onViewportChange = () => {
            if (!active) return;
            if (rafId) cancelAnimationFrame(rafId);
            rafId = requestAnimationFrame(paintSpotlight);
        };

        function renderStep() {
            const def = STEPS[step] || STEPS[0];
            if (descEl) descEl.textContent = tr(def.descKey);
            if (stepsEl) {
                stepsEl.querySelectorAll('.sv-onb-item').forEach((li, i) => {
                    li.classList.toggle('is-current', i === step);
                    li.classList.toggle('is-done', i < step);
                });
            }
            dots.forEach((d, i) => d.classList.toggle('is-active', i === step));
            if (nextBtn) {
                nextBtn.classList.remove('sv-hidden');
                nextBtn.textContent = step >= STEPS.length - 1 ? tr('restore.onboarding_ack') : tr('restore.onboarding_next');
            }
            onViewportChange();
            const target = resolveTarget(def);
            if (target && target.scrollIntoView) target.scrollIntoView({ block: 'center', behavior: 'auto' });
            onViewportChange();
        }

        function closeTour() {
            if (!active && modal.classList.contains('sv-hidden')) return;
            active = false;
            modal.classList.remove('show');
            hideSpotlight();
            window.removeEventListener('resize', onViewportChange);
            window.removeEventListener('scroll', onViewportChange, true);
            setTimeout(() => { if (!active) SvVisibility.hide(modal); }, 300);
            try { localStorage.setItem('sv_onboarding_seen_v2', '1'); } catch (e) { /* ignore */ }
            const prev = modal._previousFocus;
            modal._previousFocus = null;
            if (prev && typeof prev.focus === 'function') prev.focus();
        }

        function startTour() {
            modal._previousFocus = document.activeElement;
            step = 0;
            active = true;
            SvVisibility.show(modal, 'flex');
            window.addEventListener('resize', onViewportChange);
            window.addEventListener('scroll', onViewportChange, true);
            requestAnimationFrame(() => {
                if (!active) return;
                modal.classList.add('show');
                renderStep();
                if (nextBtn) nextBtn.focus();
            });
        }

        function nextStep() {
            if (!active) return;
            if (step < STEPS.length - 1) { step += 1; renderStep(); }
            else closeTour();
        }

        if (nextBtn) nextBtn.addEventListener('click', nextStep);
        if (closeBtn) closeBtn.addEventListener('click', closeTour);
        if (skipBtn) skipBtn.addEventListener('click', closeTour);
        // 注意：不再监听 overlay 自身遮罩点击——tour overlay 背景透明且 pointer-events:none，用户可直接操作目标控件

        const modalApi = (window.SeedVR2Components && window.SeedVR2Components.modal) || null;
        if (modalApi && modalApi.registerModalCloseHook) modalApi.registerModalCloseHook('onboardingModal', closeTour);
        window.SeedVR2Onboarding = { start: startTour, close: closeTour };

        let seen = '1';
        try { seen = localStorage.getItem('sv_onboarding_seen_v2'); } catch (e) { seen = '1'; }
        if (!seen) {
            startTour();
            try { localStorage.setItem('sv_onboarding_seen_v2', '1'); } catch (e) { /* ignore */ }
        }
    })();

    // 协议确认浮层（P0-3 合并）：与 base.html 许可横幅共用 app.js 的
    // fetchLicenseState / acceptLicense —— 版本源取服务端，localStorage 只缓存已接受版本。
    // 必须勾选后关闭，无遮罩关闭；接受动作走 /api/license/accept（带 CSRF 头）。
    (function() {
        var box = document.getElementById('agreementModal');
        if (!box) return;
        var chk = document.getElementById('agreementChk');
        var btn = document.getElementById('agreementAck');

        function show() {
            SvVisibility.show(box, 'flex');
            requestAnimationFrame(function() { box.classList.add('show'); });
        }
        function hide() {
            box.classList.remove('show');
            setTimeout(function() { SvVisibility.hide(box); }, 300);
        }

        if (chk && btn) {
            chk.addEventListener('change', function() {
                btn.disabled = !chk.checked;
                btn.style.opacity = chk.checked ? '1' : '.5';
            });
            btn.addEventListener('click', async function() {
                if (!chk.checked) return;
                btn.disabled = true;
                try {
                    await SeedVR2.acceptLicense();
                    hide();
                } catch (err) {
                    btn.disabled = false;
                    SeedVR2.toast(tr('license.accept_failed') + ': ' + err.message, 'error', 8000);
                }
            });
        }

        (async function() {
            try {
                if (!window.SeedVR2 || !SeedVR2.fetchLicenseState) return;
                var st = await SeedVR2.fetchLicenseState();
                if (st && st.needShow) show();
            } catch (e) { /* 许可接口不可用时不阻断主流程 */ }
        })();
    })();

    // 上传区
    const restoreFileHandlers = {
        onFileSelected: (file) => {
            clearExternalPathFile();
            SvVisibility.show(els.fileInfo, 'flex');
            const isImage = file.type.startsWith('image/');
            const isVideo = file.type.startsWith('video/');
            const iconClass = isImage ? 'bi-image' : 'bi-film';

            if (previewObjectUrl) {
                URL.revokeObjectURL(previewObjectUrl);
                previewObjectUrl = null;
            }
            previewObjectUrl = URL.createObjectURL(file);

            const fileInfoHtml = `
                <div class="sv-fileinfo-main">
                    <i class="bi ${iconClass}"></i>
                    <span class="sv-fileinfo-name" title="${SeedVR2.escapeHtml(file.name)}">${SeedVR2.escapeHtml(file.name)}</span>
                    <span class="sv-fileinfo-size">${SeedVR2.formatFileSize(file.size)}</span>
                    <span class="sv-fileinfo-duration" id="fileDuration"></span>
                </div>
                <button type="button" class="sv-btn sv-btn-outline sv-btn-xs" id="btnChangeFile">
                    <i class="bi bi-arrow-repeat"></i> ${tr('restore.change_file')}
                </button>
            `;
            els.fileInfo.innerHTML = fileInfoHtml;

            const btnChangeFile = document.getElementById('btnChangeFile');
            if (btnChangeFile) {
                btnChangeFile.addEventListener('click', (e) => {
                    e.stopPropagation();
                    els.fileInput.click();
                });
            }

            if (isVideo) {
                const tempVideo = document.createElement('video');
                tempVideo.preload = 'metadata';
                tempVideo.src = previewObjectUrl;
                tempVideo.onloadedmetadata = () => {
                    const durationEl = document.getElementById('fileDuration');
                    if (durationEl && tempVideo.duration && isFinite(tempVideo.duration)) {
                        const mins = Math.floor(tempVideo.duration / 60);
                        const secs = Math.floor(tempVideo.duration % 60);
                        durationEl.textContent = `${mins}:${secs.toString().padStart(2, '0')}`;
                    }
                    URL.revokeObjectURL(tempVideo.src);
                };
                tempVideo.onerror = () => {
                    URL.revokeObjectURL(tempVideo.src);
                };
            }

            if (isImage) {
                els.imagePreview.src = previewObjectUrl;
                SvVisibility.show(els.imagePreview, 'block');
                if (els.imagePreviewContainer) {
                    SvVisibility.show(els.imagePreviewContainer, 'flex');
                    const pa = document.getElementById('previewArea');
                    if (pa) pa.classList.add('has-content');
                }
                // 预览查看器：滚轮缩放 / 拖动平移 / 双击适配 / 放大镜
                try { SeedVR2.initPreviewViewer('previewStage', 'previewImgWrap', 'imagePreview'); } catch(e) {}
                const mgBtn = document.getElementById('btnMagnifier');
                if (mgBtn) { mgBtn.removeAttribute('disabled'); mgBtn.classList.remove('active'); }
                // 应用查看偏好：上次开启的放大镜自动恢复
                try {
                    const _vp = JSON.parse(localStorage.getItem('sv_view_prefs') || '{}');
                    const _pv = SeedVR2.getActivePreviewViewer ? SeedVR2.getActivePreviewViewer() : null;
                    if (_pv && _vp.magnifier) { _pv.setMagnifier(true); if (mgBtn) mgBtn.classList.add('active'); }
                } catch(e) {}
                const wg = document.getElementById('workflowGuide');
                if (wg) SvVisibility.hide(wg);
                // 两倍模式：自动根据图片短边 × 2 填分辨率
                autoSetResolutionFromImage(file).catch(() => { /* 忽略非致命错误 */ });
            } else {
                SvVisibility.hide(els.imagePreview);
                // 两倍模式：自动根据视频宽高短边 × 2 填分辨率
                autoSetResolutionFromVideo(file).catch(() => { /* 忽略非致命错误 */ });
            }
            // 保存文件元信息到持久化会话，切页回来可恢复
            try {
                SeedVR2.saveRestoreSession({
                    fileName: file.name,
                    fileSize: SeedVR2.formatFileSize(file.size),
                    taskType: isVideo ? 'video' : 'image',
                    status: 'uploaded'
                });
            } catch(e) {}
            updateStartButton();
        },
        onFileCleared: () => {
            clearExternalPathFile();
            SvVisibility.hide(els.fileInfo);
            els.fileInfo.innerHTML = '';
            if (previewObjectUrl) {
                URL.revokeObjectURL(previewObjectUrl);
                previewObjectUrl = null;
            }
            SvVisibility.hide(els.imagePreview);
            els.imagePreview.src = '';
            if (els.imagePreviewContainer) SvVisibility.hide(els.imagePreviewContainer);
            // 销毁预览查看器并禁用放大镜
            try { SeedVR2.destroyPreviewViewer(); } catch(e) {}
            const mgBtn = document.getElementById('btnMagnifier');
            if (mgBtn) { mgBtn.setAttribute('disabled', ''); mgBtn.classList.remove('active'); }
            const wg = document.getElementById('workflowGuide');
            if (wg) SvVisibility.show(wg);
            // 文件清除时也清理持久化会话
            try { SeedVR2.saveRestoreSession({ status: 'cleared' }); } catch(e) {}
            resetResolutionState();
            updateStartButton();
        },
    };

    SeedVR2.setupUploadZone(els.uploadZone, els.fileInput, restoreFileHandlers);

    // Ctrl+V 粘贴上传（移植自 VOSR2-Lite）：复用同一套选择回调，仅补一条提示。
    // 视频无法从剪贴板取得，故实际只对图片生效。
    SeedVR2.setupPasteUpload(els.uploadZone, els.fileInput,
        Object.assign({}, restoreFileHandlers, {
            onPasted: () => SeedVR2.toast(tr('restore.pasted'), 'info'),
        }));

    // 清除图片按钮
    const btnClearImage = document.getElementById('btnClearImage');
    if (btnClearImage) {
        btnClearImage.addEventListener('click', (e) => {
            e.stopPropagation();
            clearExternalPathFile();
            // 清空文件input
            els.fileInput.value = '';
            // 触发onFileCleared回调
            if (previewObjectUrl) {
                URL.revokeObjectURL(previewObjectUrl);
                previewObjectUrl = null;
            }
            SvVisibility.hide(els.fileInfo);
            els.fileInfo.innerHTML = '';
            SvVisibility.hide(els.imagePreview);
            els.imagePreview.src = '';
            if (els.imagePreviewContainer) SvVisibility.hide(els.imagePreviewContainer);
            // 销毁预览查看器 / 关闭放大镜
            try { SeedVR2.destroyPreviewViewer(); } catch(e) {}
            const mgBtn = document.getElementById('btnMagnifier');
            if (mgBtn) { mgBtn.setAttribute('disabled', ''); mgBtn.classList.remove('active'); }
            // 重置结果区域（对比滑块/视频播放器）
            const resultCard = document.getElementById('resultCard');
            const compareCard = document.getElementById('compareCard');
            const resultVideo = document.getElementById('resultVideo');
            if (resultCard) SvVisibility.hide(resultCard);
            if (compareCard) SvVisibility.hide(compareCard);
            if (resultVideo) { SvVisibility.hide(resultVideo); resultVideo.src = ''; }
            if (SeedVR2.getActiveCompareSlider) {
                const cs = SeedVR2.getActiveCompareSlider();
                if (cs && cs.setMagnifier) cs.setMagnifier(false);
            }
            // 清除 sessionStorage 中的结果缓存
            try { sessionStorage.removeItem('sv_restore_result'); } catch(e) {}
            // 显示上传区域
            const wg = document.getElementById('workflowGuide');
            if (wg) SvVisibility.show(wg);
            // 清除持久化会话
            try { localStorage.removeItem('sv_restore_session'); } catch(e) {}
            resetResolutionState();
            updateStartButton();
        });
    }

    // 文件夹浏览
    if (els.btnBrowseFolder) {
        els.btnBrowseFolder.addEventListener('click', () => {
            SeedVR2.openDirBrowser(els.folderPath.value, (path) => {
                els.folderPath.value = path;
            });
        });
    }

    // 扫描文件夹（带防重复提交保护）
    let isScanning = false;
    async function scanFolder() {
        if (isScanning) return; // 防止重入
        const path = els.folderPath.value.trim();
        if (!path) {
            SeedVR2.toast(tr('restore.please_select_folder'), 'warning');
            return;
        }
        isScanning = true;
        const originalHtml = els.btnScanFolder.innerHTML;
        els.btnScanFolder.disabled = true;
        els.btnScanFolder.innerHTML = '<span class="sv-spinner sv-spinner-sm"></span> ' + tr('restore.scanning');
        // 扫描开始时清空之前的结果
        els.scanResults.innerHTML = `<div class="sv-alert sv-alert-info"><span class="sv-spinner sv-spinner-sm"></span> ${tr('restore.scanning')}</div>`;
        try {
            const data = await SeedVR2.api.get(`/api/restore/scan-folder?folder_path=${encodeURIComponent(path)}`);
            scannedFiles = data.files || [];
            if (scannedFiles.length === 0) {
                els.scanResults.innerHTML = `<div class="sv-alert sv-alert-warning"><i class="bi bi-exclamation-triangle"></i> ${tr('restore.no_files_found')}</div>`;
                SeedVR2.toast(tr('restore.no_files_found'), 'warning', 5000);
                return;
            }
            // 统计文件类型
            const videoCount = scannedFiles.filter(f => f.type === 'video').length;
            const imageCount = scannedFiles.filter(f => f.type === 'image').length;
            const totalSize = scannedFiles.reduce((sum, f) => sum + (f.size || 0), 0);
            const totalSizeMB = (totalSize / 1024 / 1024).toFixed(1);
            const totalText = tr('restore.found_files').replace('{total}', scannedFiles.length);
            const typeStats = [];
            if (videoCount > 0) typeStats.push(`<i class="bi bi-film"></i> ${videoCount} ${tr('restore.video_files')}`);
            if (imageCount > 0) typeStats.push(`<i class="bi bi-image"></i> ${imageCount} ${tr('restore.image_files')}`);

            // 生成文件列表（仅展示前 10 个，添加滚动和统计提示）
            const previewCount = Math.min(scannedFiles.length, 10);
            const listHtml = scannedFiles.slice(0, previewCount).map(f => {
                const icon = f.type === 'video' ? 'bi-film' : 'bi-image';
                const sizeText = f.size ? (f.size / 1024 / 1024).toFixed(2) + ' MB' : '';
                return `<div class="sv-batch-file-item">
                    <i class="bi ${icon} sv-text-muted"></i>
                    <span class="bf-name" title="${SeedVR2.escapeHtml(f.path)}">${SeedVR2.escapeHtml(f.relative)}</span>
                    ${sizeText ? `<span class="sv-text-xs sv-text-muted sv-ml-auto" title="${SeedVR2.escapeHtml(tr('restore.file_size_label').replace('{size}', sizeText))}">${sizeText}</span>` : ''}
                </div>`;
            }).join('');

            const remainingCount = scannedFiles.length - previewCount;
            const moreInfo = remainingCount > 0
                ? `<div class="sv-text-xs sv-text-muted sv-mt-1 sv-flex sv-align-center">
                       <i class="bi bi-list-ul sv-mr-1"></i> ... ${tr('restore.and_more')} <strong>${remainingCount}</strong> ${tr('restore.more_files')}
                   </div>`
                : '';

            els.scanResults.innerHTML = `
                <div class="sv-alert sv-alert-success sv-mb-2">
                    <div class="sv2-scan-head">
                        <div class="sv2-scan-flex1">
                            <div class="sv2-scan-title-row">
                                <i class="bi bi-check-circle-fill sv-font-lg sv2-scan-check"></i>
                                <strong class="sv2-scan-total">${totalText}</strong>
                            </div>
                            <div class="sv-text-xs sv-flex sv-gap-3 sv-flex-wrap sv2-scan-stats">
                                ${typeStats.join('')}
                                <span><i class="bi bi-hdd"></i> ${totalSizeMB} MB</span>
                                <span><i class="bi bi-folder"></i> ${SeedVR2.escapeHtml(path)}</span>
                            </div>
                        </div>
                    </div>
                </div>
                <div class="sv-batch-file-list sv-batch-file-list-scanned">
                    ${listHtml}
                    ${moreInfo}
                </div>
                <div class="sv-text-xs sv-text-muted sv-mt-2 sv-flex sv-align-center sv-flex-wrap">
                    <i class="bi bi-info-circle sv-mr-1"></i>
                    ${tr('restore.batch_tip')}
                </div>
            `;
            // 启用批量开始按钮
            if (els.btnStartBatch) {
                els.btnStartBatch.disabled = false;
                els.btnStartBatch.classList.remove('is-disabled');
            }
            SeedVR2.toast(totalText, 'success', 3000);
        } catch (err) {
            els.scanResults.innerHTML = '';
            if (isForbiddenError(err)) {
                // 403：目录不在白名单 → 渲染自助加白提示块（无需后端介入）
                const deniedPath = els.folderPath.value.trim();
                els.scanResults.innerHTML = `
                    <div class="sv-alert sv-alert-warning sv-mb-2" role="alert">
                        <i class="bi bi-shield-exclamation"></i>
                        <div>
                            <strong>${tr('restore.dir_not_allowed')}</strong>
                            <div class="sv-text-xs sv-text-break sv-mt-1">${SeedVR2.escapeHtml(deniedPath)}</div>
                            <div class="sv-text-xs sv-text-muted sv-mt-1">${tr('restore.dir_not_allowed_desc')}</div>
                            <button type="button" class="sv-btn sv-btn-secondary sv-btn-sm sv-mt-2" id="btnAllowDirAdd">
                                <i class="bi bi-plus-circle"></i> ${tr('restore.allow_dir_add_scan')}
                            </button>
                        </div>
                    </div>`;
                const addBtn = document.getElementById('btnAllowDirAdd');
                if (addBtn) addBtn.addEventListener('click', addCurrentFolderToAllowedDirs);
            } else {
                SeedVR2.toast(tr('restore.scan_failed') + ': ' + err.message, 'error', 8000);
            }
        } finally {
            els.btnScanFolder.disabled = false;
            els.btnScanFolder.innerHTML = originalHtml;
            isScanning = false;
        }
    }

    if (els.btnScanFolder) {
        els.btnScanFolder.addEventListener('click', scanFolder);
    }

    // ===== 允许目录（白名单）自助管理 =====
    /**
     * 判断错误是否为 403 权限类错误。
     * SeedVR2.api.get/post 目前抛出纯 Error（message 来自后端 detail / 状态码文案），
     * 此处同时兼容未来带 status 字段的错误对象。
     */
    function isForbiddenError(err) {
        if (!err) return false;
        if (err.status === 403) return true;
        const msg = String(err.message || '');
        return /403|forbidden|不允许扫描|不在允许|允许的目录|无权限|无权访问|权限不足|禁止访问|拒绝访问|白名单|越权/i.test(msg);
    }

    /** 读取当前允许目录白名单：GET /api/system/settings → security.allowed_base_dirs */
    async function fetchAllowedDirs() {
        const data = await SeedVR2.api.get('/api/system/settings');
        const dirs = data && data.security && Array.isArray(data.security.allowed_base_dirs)
            ? data.security.allowed_base_dirs
            : [];
        return dirs.filter(d => typeof d === 'string' && d.trim() !== '');
    }

    // ===== 上传大小上限（D1：前置校验，避免整文件传完才被后端 400 拒掉） =====
    const uploadLimits = { imageMb: 0, videoMb: 0, loaded: false };
    let uploadLimitsPromise = null;
    function fetchUploadLimits() {
        if (uploadLimitsPromise) return uploadLimitsPromise;
        uploadLimitsPromise = (async () => {
            try {
                const data = await SeedVR2.api.get('/api/system/settings');
                const sec = (data && data.security) || {};
                const img = Number(sec.max_upload_image_mb);
                const vid = Number(sec.max_upload_video_mb);
                if (Number.isFinite(img) && img > 0) uploadLimits.imageMb = img;
                if (Number.isFinite(vid) && vid > 0) uploadLimits.videoMb = vid;
                uploadLimits.loaded = true;
            } catch (err) {
                // 读不到上限时不做前置拦截，由后端 400 兜底（不阻断正常上传）
                uploadLimitsPromise = null;
            }
        })();
        return uploadLimitsPromise;
    }

    /** 把上传进度映射到进度卡（上传阶段与推理进度共用同一张卡） */
    function renderUploadProgress(loaded, total, startedAt) {
        if (!total) return;
        const pct = Math.max(0, Math.min(100, Math.round((loaded / total) * 100)));
        const bar = document.getElementById('progressBar');
        if (bar) bar.style.transform = 'scaleX(' + (pct / 100) + ')';
        const pctEl = document.getElementById('progressPct');
        if (pctEl) pctEl.textContent = pct + '%';
        const status = document.getElementById('taskStatus');
        if (status) status.textContent = tr('restore.upload_stage');
        const stage = document.getElementById('progressStage');
        if (stage) stage.textContent = tr('restore.upload_stage');
        const text = document.getElementById('progressText');
        if (text) {
            const mb = (n) => (n / 1048576).toFixed(1);
            const secs = Math.max(0.001, (Date.now() - startedAt) / 1000);
            text.textContent = tr('restore.upload_progress')
                .replace('{done}', mb(loaded))
                .replace('{total}', mb(total))
                .replace('{speed}', (loaded / 1048576 / secs).toFixed(1));
        }
    }

    /** 整体保存允许目录白名单：POST /api/system/settings { allowed_base_dirs } */
    async function saveAllowedDirs(dirs) {
        await SeedVR2.api.post('/api/system/settings', { allowed_base_dirs: dirs });
    }

    // ===== torch.compile 分阶段开关（DiT / VAE） =====
    // 走 /api/system/settings 而非修复表单：编译在模型加载期套用到网络上，
    // 每次请求单独改没有意义（重启 inductor 编译比省下的时间更贵），故按全局设置处理。
    const COMPILE_TOGGLES = [
        { id: 'compileDit', field: 'torch_compile_dit', labelKey: 'restore.compile_dit' },
        { id: 'compileVae', field: 'torch_compile_vae', labelKey: 'restore.compile_vae' }
    ];

    async function refreshCompileToggles() {
        try {
            const data = await SeedVR2.api.get('/api/system/settings');
            const perf = (data && data.performance) || {};
            COMPILE_TOGGLES.forEach(({ id, field }) => {
                const el = document.getElementById(id);
                if (el) el.checked = !!perf[field];
            });
            applyCompileAvailability(perf);
        } catch (err) {
            // 读失败保持未勾选即可，绝不弹错打断页面初始化
        }
    }

    /** 本机编译不可用时把开关置灰并写明原因。
     *
     * 后端只查 hasattr(torch,'compile') 会恒真，实际 torch.compile 可能因缺 triton /
     * 未启用 UTF-8 模式而静默回退 —— 于是开关"能勾、能存、不生效"。这里按 compile_available
     * 呈现真相；字段缺失（连到旧后端）时按可用处理，避免误伤。
     */
    function applyCompileAvailability(perf) {
        const available = perf.compile_available !== false;
        const hint = document.getElementById('compileHint');
        COMPILE_TOGGLES.forEach(({ id }) => {
            const el = document.getElementById(id);
            if (!el) return;
            el.disabled = !available;
            const label = el.closest('label');
            if (label) label.style.opacity = available ? '' : '0.5';
        });
        if (!hint) return;
        if (available) {
            hint.hidden = true;
            hint.textContent = '';
            return;
        }
        const reason = perf.compile_reason ? ': ' + String(perf.compile_reason).slice(0, 120) : '';
        hint.textContent = tr('restore.compile_unavailable') + reason;
        hint.hidden = false;
    }

    function bindCompileToggles() {
        COMPILE_TOGGLES.forEach(({ id, field, labelKey }) => {
            const el = document.getElementById(id);
            if (!el || el.dataset.compileBound === '1') return;
            el.dataset.compileBound = '1';
            el.addEventListener('change', async () => {
                const wanted = el.checked;
                el.disabled = true;
                try {
                    const payload = {};
                    payload[field] = wanted;
                    await SeedVR2.api.post('/api/system/settings', payload);
                    const name = I[labelKey] || id;
                    SeedVR2.toast(
                        tr('restore.compile_saved') + ' · ' + name + ' → ' + (wanted ? 'ON' : 'OFF'),
                        'success'
                    );
                } catch (err) {
                    el.checked = !wanted; // 写失败必须回滚，否则 UI 显示与 config 不一致
                    SeedVR2.toast(tr('restore.compile_save_failed') + ': ' + err.message, 'error', 8000);
                } finally {
                    el.disabled = false;
                }
            });
        });
    }

    /** 渲染允许目录列表到管理面板（#allowDirsList） */
    async function refreshAllowedDirsList() {
        const listEl = document.getElementById('allowDirsList');
        if (!listEl) return;
        try {
            const dirs = await fetchAllowedDirs();
            if (dirs.length === 0) {
                listEl.innerHTML = `<div class="sv-text-xs sv-text-muted">${tr('restore.allow_dirs_empty')}</div>`;
                return;
            }
            const defaultDirs = ['outputs/', 'data/uploads/'];
            const items = dirs.map((dir, idx) => {
                const isDefault = defaultDirs.indexOf(dir) !== -1;
                return `<div class="sv-flex sv-gap-2 sv-mt-1">
                    <code class="sv-text-xs sv-text-break">${SeedVR2.escapeHtml(dir)}</code>
                    <button type="button" class="sv-btn sv-btn-outline sv-btn-sm sv2-allow-dir-del"
                            data-dir-index="${idx}" data-dir="${SeedVR2.escapeHtml(dir)}"
                            title="${isDefault ? SeedVR2.escapeHtml(tr('restore.allow_dir_delete_default_warn')) : ''}">${tr('restore.allow_dir_delete')}</button>
                </div>`;
            }).join('');
            listEl.innerHTML = items;
            listEl.querySelectorAll('button[data-dir-index]').forEach((btn) => {
                btn.addEventListener('click', () => {
                    removeAllowedDir(btn.getAttribute('data-dir'));
                });
            });
        } catch (err) {
            listEl.innerHTML = `<div class="sv-text-xs sv-text-muted">${tr('restore.allow_dirs_load_failed')}: ${SeedVR2.escapeHtml(err.message || '')}</div>`;
        }
    }

    /** 从白名单删除目录；删除默认目录前先弹确认提示 */
    function removeAllowedDir(dir) {
        const doRemove = async () => {
            try {
                const dirs = await fetchAllowedDirs();
                const next = dirs.filter(d => d !== dir);
                await saveAllowedDirs(next);
                SeedVR2.toast(tr('restore.allow_dir_removed'), 'success');
                await refreshAllowedDirsList();
            } catch (err) {
                SeedVR2.toast(tr('restore.allow_dir_remove_failed') + ': ' + err.message, 'error', 8000);
            }
        };
        if (dir === 'outputs/' || dir === 'data/uploads/') {
            if (typeof SeedVR2.confirm === 'function') {
                SeedVR2.confirm(
                    tr('restore.allow_dir_delete_title'),
                    tr('restore.allow_dir_delete_default_warn'),
                    doRemove
                );
                return;
            }
        }
        doRemove();
    }

    /** 把当前 folderPath 加入允许目录白名单并自动重新扫描（403 自助处理） */
    async function addCurrentFolderToAllowedDirs() {
        const path = els.folderPath.value.trim();
        if (!path) {
            SeedVR2.toast(tr('restore.please_select_folder'), 'warning');
            return;
        }
        const btn = document.getElementById('btnAllowDirAdd');
        if (btn) {
            btn.disabled = true;
            btn.innerHTML = '<span class="sv-spinner sv-spinner-sm"></span> ' + tr('restore.allow_dir_adding');
        }
        try {
            const dirs = await fetchAllowedDirs();
            const norm = (p) => p.replace(/[\\/]+$/, '').toLowerCase();
            const existed = dirs.some(d => norm(d) === norm(path));
            if (!existed) {
                dirs.push(path);
                await saveAllowedDirs(dirs);
            }
            SeedVR2.toast(tr('restore.allow_dir_added'), 'success');
            await refreshAllowedDirsList();
            await scanFolder();
        } catch (err) {
            SeedVR2.toast(tr('restore.allow_dir_add_failed') + ': ' + err.message, 'error', 8000);
        } finally {
            if (btn) {
                btn.disabled = false;
                btn.innerHTML = '<i class="bi bi-plus-circle"></i> ' + tr('restore.allow_dir_add_scan');
            }
        }
    }

    // 面板展开时刷新允许目录列表
    const allowDirsPanel = document.getElementById('allowDirsPanel');
    if (allowDirsPanel) {
        allowDirsPanel.addEventListener('toggle', () => {
            if (allowDirsPanel.open) refreshAllowedDirsList();
        });
    }

    // 收集表单参数
    function collectParams() {
        const params = new FormData();

        // 基础参数（含隐藏字段）
        document.querySelectorAll('#paramsSidebar input[name], #paramsSidebar select[name]').forEach(input => {
            if (input.closest('#advParams') || input.disabled) return;
            if (input.type === 'checkbox') {
                if (input.checked) params.append(input.name, input.value || 'true');
            } else if (input.name) {
                params.append(input.name, input.value);
            }
        });

        // 高级参数（disabled 控件一律不提交，遵循 HTML 表单语义；锁定组值由同名启用 hidden 提供）
        if (els.advParams) els.advParams.querySelectorAll('input[name], select[name]').forEach(input => {
            if (input.disabled) return;
            if (input.type === 'checkbox') {
                if (input.checked) params.append(input.name, input.value || 'true');
            } else if (input.name) {
                params.append(input.name, input.value);
            }
        });

        return params;
    }

    // 将 batch_size 修正为最近的 4n+1 值（1,5,9,13,...）
    function normalizeBatchSize() {
        const batchSizeEl = document.getElementById('batchSize');
        if (!batchSizeEl) return true;
        const raw = batchSizeEl.value;
        const val = parseInt(raw, 10);
        if (!Number.isFinite(val) || val < 1) {
            batchSizeEl.value = 1;
            SeedVR2.toast(tr('restore.batch_size_4n1').replace('{v}', '1'), 'warning');
            return false;
        }
        if ((val - 1) % 4 !== 0) {
            const n = Math.max(0, Math.round((val - 1) / 4));
            const corrected = 4 * n + 1;
            batchSizeEl.value = corrected;
            SeedVR2.toast(tr('restore.batch_size_4n1').replace('{v}', corrected), 'warning');
        }
        return true;
    }

    /**
     * 提交前 VRAM 预检（F4）。
     *
     * 旧流程只有侧栏底部一个手动「VRAM 预检 & 参数推荐」按钮：风险 high 的用户往往
     * 先提交、OOM 失败后再回来找参数。这里在提交路径上做一次预检，high 时弹窗给出
     * 「应用推荐参数并继续 / 仍按当前参数继续」两个出口（都不阻断提交）。
     * 预检接口不可用时静默跳过，绝不因预检失败挡掉正常提交。
     * @returns {Promise<void>}
     */
    function _vramEstimateShape() {
        const resEl = document.getElementById('resolution');
        const resolution = parseInt(resEl && resEl.value, 10) || 960;
        let width = Math.round((resolution * 16) / 9), height = resolution;
        if (lastMediaDims && lastMediaDims.width > 0 && lastMediaDims.height > 0) {
            const scale = resolution / Math.min(lastMediaDims.width, lastMediaDims.height);
            width = Math.max(16, Math.round(lastMediaDims.width * scale));
            height = Math.max(16, Math.round(lastMediaDims.height * scale));
        }
        const f = els.fileInput && els.fileInput.files && els.fileInput.files[0];
        const isVid = (f && f.type && f.type.startsWith('video/')) || (externalPathFile && externalPathFile.type && externalPathFile.type.startsWith('video/'));
        const bEl = document.getElementById('batchSize');
        const numFrames = isVid ? Math.max(1, parseInt((bEl && bEl.value) || '5', 10) || 5) : 1;
        return { width, height, numFrames };
    }

    async function preflightVramRisk() {
        try {
            const ditEl = /** @type {HTMLSelectElement|null} */ (document.getElementById('ditModel'));
            const resEl = /** @type {HTMLInputElement|null} */ (document.getElementById('resolution'));
            if (!ditEl || !resEl) return;
            const ditModel = ditEl.value || '3b';
            const shape = _vramEstimateShape();
            const modelName = ditModel.startsWith('7b_sharp_') ? '7b-sharp' : (ditModel.split('_')[0] || '3b');
            const resp = await SeedVR2.api.get(
                `/api/system/gpu/recommend-params?model_name=${encodeURIComponent(modelName)}`
                + `&width=${shape.width}&height=${shape.height}&num_frames=${shape.numFrames}`
            );
            const rec = (resp && resp.success && resp.data) ? resp.data : null;
            if (!rec || rec.risk !== 'high') return;
            const msg = tr('restore.vram_preflight_msg')
                .replace('{est}', Number(rec.estimated_vram_gb || 0).toFixed(1))
                .replace('{avail}', Number(rec.available_vram_gb || 0).toFixed(1));
            const apply = await SeedVR2.confirmAsync(tr('restore.vram_preflight_title'), msg, {
                confirmLabel: tr('restore.vram_preflight_apply'),
                cancelLabel: tr('restore.vram_preflight_keep'),
                danger: true
            });
            if (apply) {
                lastRecommendation = rec;
                const btnApply = document.getElementById('btnApplyRecommend');
                if (btnApply) btnApply.click();
            }
        } catch (err) {
            console.warn('VRAM 预检跳过（接口不可用）:', err);
        }
    }

    // 开始单文件修复（外层同步占用提交锁，直到上传完成并接管进度 SSE 或失败释放）
    async function startRestore() {
        if (isTaskBusy()) {
            SeedVR2.toast(tr('restore.task_running'), 'warning');
            return;
        }
        isSubmitting = true;
        updateStartButton();
        try {
            await _doStartRestore(makeIdempotencyKey());
        } finally {
            isSubmitting = false;
            updateStartButton();
        }
    }

    async function _doStartRestore(idempotencyKey) {
        normalizeBatchSize();
        const file = els.fileInput.files[0];
        const extFile = externalPathFile;
        if (!file && !extFile) {
            SeedVR2.toast(tr('restore.please_select_file'), 'warning');
            return;
        }

        if (gpuAvailable === false) {
            SeedVR2.toast(tr('restore.gpu_required'), 'warning');
            return;
        }
        if (gpuAvailable === 'timeout') {
            SeedVR2.toast(tr('restore.gpu_timeout'), 'warning');
            return;
        }
        if (gpuAvailable === null) {
            SeedVR2.toast(tr('restore.gpu_detecting'), 'info');
            return;
        }

        // 超限前置校验（D1）：上限来自 runtime.security.max_upload_*_mb。
        // 必须先于 F4 的 VRAM 网络预检——本地即可判定的超限文件不应发预检请求、更不该弹 VRAM 确认框。
        // 若设置请求尚未返回，等待其完成再判，避免竞态下跳过前置拦截（4 worker 并发实测踩过）。
        if (!uploadLimits.loaded) await fetchUploadLimits();
        const effectiveType = file ? (file.type || '') : (extFile.type || '');
        const effectiveSize = file ? file.size : extFile.size;
        const limitMb = effectiveType.startsWith('video/') ? uploadLimits.videoMb : uploadLimits.imageMb;
        if (limitMb > 0 && effectiveSize > limitMb * 1024 * 1024) {
            SeedVR2.toast(tr('restore.file_too_large').replace('{size}', String(limitMb)), 'error', 8000);
            return;
        }

        // 提交前 VRAM 预检（F4）：风险 high 时先给「应用推荐参数」的出口
        await preflightVramRisk();

        const params = collectParams();
        // B18：桌面拖拽大文件按路径提交（后端按路径读 + PathGuard）；普通上传走 multipart file。
        if (extFile && extFile.path) {
            params.append('file_path', extFile.path);
        } else {
            params.append('file', file);
        }

        try {
            SeedVR2.showCard('progressCard');
            SvVisibility.hide(els.resultCard);
            SvVisibility.hide(els.compareCard);
            SvVisibility.hide(els.resultVideo);

            const uploadStartedAt = Date.now();
            const res = await SeedVR2.api.submitWithLoading(els.btnStartRestore,
                SeedVR2.api.uploadRestore(params, {
                    onProgress: (loaded, total) => renderUploadProgress(loaded, total, uploadStartedAt),
                    headers: { 'Idempotency-Key': idempotencyKey }
                }),
                { loadingText: tr('restore.processing') }
            );
            const taskData = (res && res.success && res.data) ? res.data : res;
            if (!taskData || !taskData.task_id) {
                throw new Error((taskData && taskData.error && taskData.error.message) || tr('restore.failed'));
            }
            if (taskData && taskData.vram_warning) {
                // 显存预检 medium 风险提示（成本治理 P1-2）：任务已接受但推理可能明显变慢
                SeedVR2.toast(taskData.vram_warning, 'warning', 10000);
            }
            if (taskData && taskData.task_id) {
                // 立即设置当前任务ID，供取消按钮使用
                currentTaskId = taskData.task_id;
                // 保存初始会话快照
                const file = els.fileInput.files[0];
                SeedVR2.saveRestoreSession({
                    taskId: taskData.task_id,
                    taskType: taskData.task_type || 'image',
                    status: 'processing',
                    taskStatus: 'processing',
                    fileName: file ? file.name : (extFile ? extFile.name : ''),
                    fileSize: file ? SeedVR2.formatFileSize(file.size) : (extFile ? SeedVR2.formatFileSize(extFile.size) : ''),
                    progress: 0
                });
                SeedVR2.startRestoreProgressSSE(taskData.task_id, taskData.task_type || 'image');
            }
            SeedVR2.toast(tr('restore.processing'), 'info');
        } catch (err) {
            SeedVR2.toast(tr('restore.failed') + ': ' + err.message, 'error');
            SeedVR2.hideCard('progressCard');
        }
    }
    // 供 app.js 失败错误卡的「重试」调用（文件与参数保持不变，直接重跑）
    window.__retryRestore = () => startRestore();

    // 错误 toast 的「下一步」动作落点（D4）：跨页时由 app.js 跳转兜底，本页就地处理
    window.addEventListener('sv:switch-batch', (e) => {
        e.preventDefault();
        switchMode('batch');
    });
    window.addEventListener('sv:apply-recommend', (e) => {
        e.preventDefault();
        const btn = document.getElementById('btnApplyRecommend');
        if (btn) btn.click();
        else SeedVR2.toast(tr('system.vram_tool_title'), 'info');
    });

    // 开始批量修复
    async function startBatch() {
        normalizeBatchSize();
        // 并发护栏（P0-4）
        if (isTaskBusy()) {
            SeedVR2.toast(tr('restore.task_running'), 'warning');
            return;
        }
        const path = els.folderPath.value.trim();
        if (!path) {
            SeedVR2.toast(tr('restore.please_select_folder'), 'warning');
            return;
        }

        const fileCount = scannedFiles.length || 0;
        if (fileCount === 0) {
            SeedVR2.toast(tr('restore.please_scan_folder'), 'warning');
            return;
        }

        if (gpuAvailable === false) {
            SeedVR2.toast(tr('restore.gpu_required'), 'warning');
            return;
        }
        if (gpuAvailable === 'timeout') {
            SeedVR2.toast(tr('restore.gpu_timeout'), 'warning');
            return;
        }
        if (gpuAvailable === null) {
            SeedVR2.toast(tr('restore.gpu_detecting'), 'info');
            return;
        }

        // 批量处理预确认
        const confirmMsg = tr('restore.batch_confirm_msg').replace('{count}', fileCount);

        SeedVR2.confirm(
            tr('restore.batch_confirm_title'),
            confirmMsg,
            async () => {
                const params = collectParams();
                params.append('folder_path', path);

                if (isTaskBusy()) { SeedVR2.toast(tr('restore.task_running'), 'warning'); return; }
                isSubmitting = true;
                updateStartButton();
                try {
                    clearBatchResults();
                    SeedVR2.showCard('batchProgressCard');
                    const data = await SeedVR2.api.submitWithLoading(els.btnStartBatch,
                        SeedVR2.api.post('/api/restore/batch', params, { headers: { 'Idempotency-Key': makeIdempotencyKey() } }),
                        { loadingText: tr('common.processing') }
                    );
                    const batchData = data.data || data;
                    if (!batchData || !batchData.batch_id) throw new Error(tr('video.batch_start_failed'));
                    if (batchData.vram_warning) {
                        // 显存预检 medium 风险提示（成本治理 P1-2）：任务已接受但推理可能明显变慢
                        SeedVR2.toast(batchData.vram_warning, 'warning', 10000);
                    }
                    currentBatchId = batchData.batch_id;
                    batchRunning = true;
                    updateStartButton();
                    SeedVR2.saveRestoreSession({
                        taskId: 'batch_' + batchData.batch_id,
                        taskType: 'batch',
                        status: 'processing',
                        taskStatus: 'processing',
                        batchId: batchData.batch_id,
                        batchTotal: scannedFiles.length,
                        batchCompleted: 0,
                        batchFailed: 0,
                        progress: 0
                    });
                    batchStartTime = Date.now();
                    if (els.batchPercentText) els.batchPercentText.textContent = '0%';
                    if (els.batchEta) els.batchEta.textContent = '';
                    if (els.batchCurrentFile) SvVisibility.hide(els.batchCurrentFile);
                    setBatchRetry(0);
                    SeedVR2.toast(tr('video.batch_started'), 'info');
                    // 桌面壳钩子：批量任务开始 → 标题切"处理中"（浏览器模式自动跳过）
                    if (window.__seedvr2Shell && typeof window.__seedvr2Shell.onTaskStart === 'function') {
                        window.__seedvr2Shell.onTaskStart();
                    }
                    pollBatchProgress(batchData.batch_id);
                } catch (err) {
                    SeedVR2.toast(tr('video.batch_start_failed') + ': ' + err.message, 'error');
                    SeedVR2.hideCard('batchProgressCard');
                } finally {
                    isSubmitting = false;
                    updateStartButton();
                }
            }
        );
    }

    let batchEventSource = null;

    /** 停掉批量轮询与 SSE（含终态、取消、重置、重试重入） */
    function stopBatchPoll() {
        if (batchInterval) {
            clearTimeout(batchInterval);
            batchInterval = null;
        }
        if (batchEventSource) {
            batchEventSource.close();
            batchEventSource = null;
        }
    }

    // D9：优先订阅批量进度 SSE 事件流（/api/restore/batch/{id}/progress/stream）；
    // SSE 不可用（测试禁用 / 网络失败）时无缝回退到指数退避轮询。
    function pollBatchProgress(batchId) {
        stopBatchPoll();
        batchPollErrors = 0;
        if (window.__svDisableSSE === true || typeof EventSource === 'undefined') {
            pollBatchOnce(batchId, 0);
            return;
        }
        try {
            const es = new EventSource(`/api/restore/batch/${batchId}/progress/stream`);
            batchEventSource = es;
            es.onmessage = (event) => {
                try {
                    const data = JSON.parse(event.data);
                    const done = applyBatchProgress(data, batchId);
                    if (done) { stopBatchPoll(); }
                } catch (e) { console.error('Batch SSE parse error:', e); }
            };
            es.onerror = () => {
                // 只有本批量任务仍处于运行中且句柄匹配时才回退轮询，避免终态停止后旧流触发二次轮询
                if (batchEventSource !== es || !batchRunning || currentBatchId !== batchId) return;
                es.close(); batchEventSource = null;
                pollBatchOnce(batchId, BATCH_POLL_BASE_MS);
            };
        } catch (e) {
            pollBatchOnce(batchId, 0);
        }
    }

    /** 把一份批量进度快照渲染到进度卡；返回是否终态。轮询与 SSE 共用同一渲染口径。 */
    function applyBatchProgress(data, batchId) {
        const cached = {
            total: data.total || 0,
            completed: data.completed || 0,
            failed: data.failed || 0,
            current_index: data.current_index || 0,
            current_file: data.current_file || '',
            current_progress: data.current_progress || 0,
        };
        const total = cached.total || 0;
        const completed = cached.completed || 0;
        const failed = cached.failed || 0;
        const progress = total > 0 ? Math.round((completed / total) * 100) : 0;

        els.batchProgressBar.style.transform = `scaleX(${progress / 100})`;
        SeedVR2.saveRestoreSession({
            batchCompleted: completed,
            batchFailed: failed,
            progress: progress,
            taskStatus: data.status || 'processing'
        });
        els.batchProgressBar.setAttribute('aria-valuenow', progress);
        els.batchProgressText.textContent = `${completed} / ${total}`;
        els.batchCompleted.textContent = completed;
        els.batchFailed.textContent = failed;
        if (els.batchPercentText) els.batchPercentText.textContent = progress + '%';

        if (els.batchCurrentFile && cached.current_file) {
            SvVisibility.show(els.batchCurrentFile);
            const nameSpan = els.batchCurrentFile.querySelector('span');
            const pct = Math.round(Number(cached.current_progress) || 0);
            const label = pct > 0 ? cached.current_file + ' · ' + pct + '%' : cached.current_file;
            if (nameSpan) nameSpan.textContent = label;
            els.batchCurrentFile.title = label;
        }

        if (els.batchEta && batchStartTime && completed > 0 && progress < 100) {
            const elapsedMs = Date.now() - batchStartTime;
            const msPerFile = elapsedMs / completed;
            const remainingFiles = total - completed;
            const etaMs = msPerFile * remainingFiles;
            if (etaMs < 60000) {
                els.batchEta.textContent = tr('restore.eta') + ': ' + Math.ceil(etaMs / 1000) + 's';
            } else {
                const etaMin = Math.floor(etaMs / 60000);
                const etaSec = Math.ceil((etaMs % 60000) / 1000);
                els.batchEta.textContent = tr('restore.eta') + ': ' + etaMin + 'm ' + etaSec + 's';
            }
        }

        if (data.status === 'completed' || data.status === 'failed' || data.status === 'cancelled') {
            stopBatchPoll();
            batchStartTime = null;
            batchRunning = false;
            updateStartButton();
            els.batchStatus.className = data.status === 'completed' ? 'sv-badge sv-badge-completed' : 'sv-badge sv-badge-failed';
            els.batchStatus.textContent = I[`status.${data.status}`] || data.status;
            if (els.batchPercentText) els.batchPercentText.textContent = data.status === 'completed' ? '100%' : progress + '%';
            if (els.batchEta) els.batchEta.textContent = data.status === 'completed' ? tr('restore.completed') : '';
            if (els.batchCurrentFile) SvVisibility.hide(els.batchCurrentFile);
            setBatchRetry(failed);
            renderBatchResults(batchId, data.results || [], data.media_type || 'image');
            SeedVR2.toast(tr('video.batch_completed').replace('{completed}', completed).replace('{failed}', failed), data.status === 'completed' ? 'success' : 'error');
            if (window.__seedvr2Shell && typeof window.__seedvr2Shell.onTaskEnd === 'function') {
                window.__seedvr2Shell.onTaskEnd(data.status);
            }
            return true;
        }
        return false;
    }

    /**
     * 单次批量进度查询 + 自我调度（D2）。
     *
     * 旧实现是固定 1s `setInterval`：网络抖动时每 1s 堆一个失败请求、页面隐藏
     * （切标签/最小化）时继续空转、失败也不可见。现改为：
     * - 基线 2s；连续失败按 2s→4s→8s→15s 指数退避（上限 15s）；
     * - `document.hidden` 时只保留计时不请求，回前台自动续上；
     * - 连续 5 次失败 pop toast 并停止轮询（不静默死循环）。
     * @param {string} batchId - 批量任务 ID
     * @param {number} delay - 本次调度延迟（毫秒）
     */
    function pollBatchOnce(batchId, delay) {
        stopBatchPoll();
        batchInterval = setTimeout(async () => {
            if (document.hidden) {
                // 页面不可见：跳过请求、不算失败，用最长间隔保活等待回前台
                pollBatchOnce(batchId, BATCH_POLL_MAX_MS);
                return;
            }
            try {
                const res = await SeedVR2.api.get(`/api/restore/batch/${batchId}/progress`);
                const data = res.data || res;
                batchPollErrors = 0;
                const done = applyBatchProgress(data, batchId);
                if (done) return;
                pollBatchOnce(batchId, BATCH_POLL_BASE_MS);
            } catch (err) {
                batchPollErrors += 1;
                console.error('Batch poll error (' + batchPollErrors + '):', err);
                if (batchPollErrors >= BATCH_POLL_MAX_ERRORS) {
                    stopBatchPoll();
                    // 轮询彻底失败时同步复位运行态与按钮，避免按钮永久禁用卡死
                    batchRunning = false;
                    updateStartButton();
                    if (els.batchStatus) {
                        els.batchStatus.className = 'sv-badge sv-badge-failed';
                        els.batchStatus.textContent = tr('status.failed');
                    }
                    if (window.__seedvr2Shell && typeof window.__seedvr2Shell.invoke === 'function') {
                        Promise.resolve(window.__seedvr2Shell.invoke('set_window_busy', { busy: false })).catch(() => {});
                    }
                    SeedVR2.toast(
                        tr('restore.batch_poll_failed').replace('{count}', String(batchPollErrors)),
                        'error',
                        10000
                    );
                    return;
                }
                const backoff = Math.min(BATCH_POLL_MAX_MS, BATCH_POLL_BASE_MS * Math.pow(2, batchPollErrors - 1));
                pollBatchOnce(batchId, backoff);
            }
        }, delay);
    }

    /**
     * 批量重试按钮的显隐与文案（「重试 (失败数)」）。
     * 只在批量任务进入终态且有失败文件时出现；文案复用五语言词表已有的 common.retry。
     */
    function setBatchRetry(failed) {
        if (!els.btnRetryBatch) return;
        const count = Number(failed) || 0;
        els.btnRetryBatch.hidden = count <= 0;
        SvVisibility.set(els.btnRetryBatch, count > 0);
        if (count > 0) {
            els.btnRetryBatch.innerHTML = '<i class="bi bi-arrow-repeat"></i> '
                + SeedVR2.escapeHtml(tr('common.retry')) + ' (' + count + ')';
        }
    }

    /**
     * 批量结果预览（D6）。
     *
     * 批量完成后把「已完成」的产物按 results 顺序渲染成缩略图卡（视频用类型图标占位，
     * 不额外拉流），并给每条产物提供「对比」与「下载」。素材由后端
     * `GET /api/restore/batch/{id}/asset/{index}?kind=input|output` 提供（只读 + PathGuard）。
     * @param {string} batchId - 批量任务 ID
     * @param {Array<Object>} results - 后端 results 数组（path/name/status/output_path）
     * @param {string} mediaType - image | video
     */
    function renderBatchResults(batchId, results, mediaType) {
        if (!els.batchResults || !els.batchResultsGrid) return;
        const list = Array.isArray(results) ? results : [];
        const done = list.map((r, i) => ({ item: r || {}, index: i })).filter(({ item }) => item.status === 'completed');
        if (!done.length) {
            els.batchResultsGrid.innerHTML = '';
            SvVisibility.hide(els.batchResults);
            return;
        }
        const isVideo = mediaType === 'video';
        batchResultMediaType = isVideo ? 'video' : 'image';
        els.batchResultsGrid.innerHTML = done.map(({ item, index }) => {
            const name = SeedVR2.escapeHtml(item.name || '');
            const thumb = isVideo
                ? '<div class="sv2-batch-thumb is-video"><i class="bi bi-play-circle" aria-hidden="true"></i></div>'
                : `<div class="sv2-batch-thumb"><img src="${batchAssetUrl(batchId, index, 'output')}" alt="${name}" loading="lazy"></div>`;
            return `
                <div class="sv2-batch-result" data-index="${index}">
                    ${thumb}
                    <div class="sv2-batch-result-name" title="${name}">${name}</div>
                    <div class="sv2-batch-result-actions">
                        <button type="button" class="sv-btn sv-btn-sm sv-btn-outline btn-batch-compare" data-index="${index}" data-name="${name}">
                            <i class="bi bi-columns-gap" aria-hidden="true"></i> ${SeedVR2.escapeHtml(tr('restore.batch_result_open'))}
                        </button>
                        <a class="sv-btn sv-btn-sm sv-btn-outline" href="${batchAssetUrl(batchId, index, 'output')}" download>
                            <i class="bi bi-download" aria-hidden="true"></i> ${SeedVR2.escapeHtml(tr('common.download'))}
                        </a>
                    </div>
                </div>`;
        }).join('');
        SvVisibility.show(els.batchResults);
    }

    /** 批量素材 URL（kind: input | output） */
    function batchAssetUrl(batchId, index, kind) {
        return '/api/restore/batch/' + encodeURIComponent(batchId) + '/asset/' + index + '?kind=' + kind;
    }

    /** 清空并收起批量结果（新任务 / 重置 / 重试时调用） */
    function clearBatchResults() {
        closeBatchCompare();
        if (!els.batchResults) return;
        if (els.batchResultsGrid) els.batchResultsGrid.innerHTML = '';
        SvVisibility.hide(els.batchResults);
    }

    /**
     * 打开某条产物的前后对比浮层（左右并排，不引第三方组件）。
     * @param {number} index - results 下标
     * @param {string} name - 文件名（标题）
     */
    function openBatchCompare(index, name) {
        if (!currentBatchId || !els.batchCompare) return;
        const mediaType = batchResultMediaType;
        const build = (pane, kind, alt) => {
            if (!pane) return;
            pane.innerHTML = '';
            let node;
            if (mediaType === 'video') {
                node = document.createElement('video');
                node.controls = true;
                node.preload = 'metadata';
            } else {
                node = document.createElement('img');
                node.loading = 'lazy';
            }
            node.src = batchAssetUrl(currentBatchId, index, kind);
            node.alt = alt;
            pane.appendChild(node);
        };
        build(els.batchCompareBefore, 'input', tr('restore.before'));
        build(els.batchCompareAfter, 'output', tr('restore.after'));
        if (els.batchCompareTitle) els.batchCompareTitle.textContent = name || '';
        els.batchCompare.classList.add('is-open');
        els.batchCompare.setAttribute('aria-hidden', 'false');
        const closeBtn = document.getElementById('btnBatchCompareClose');
        if (closeBtn) closeBtn.focus();
    }

    /** 关闭批量对比浮层（ESC / 关闭按钮 / 点遮罩） */
    function closeBatchCompare() {
        if (!els.batchCompare) return;
        els.batchCompare.classList.remove('is-open');
        els.batchCompare.setAttribute('aria-hidden', 'true');
        if (els.batchCompareBefore) els.batchCompareBefore.innerHTML = '';
        if (els.batchCompareAfter) els.batchCompareAfter.innerHTML = '';
    }

    if (els.batchResultsGrid) {
        els.batchResultsGrid.addEventListener('click', (e) => {
            const btn = e.target.closest('.btn-batch-compare');
            if (btn) {
                openBatchCompare(parseInt(btn.dataset.index || '0', 10), btn.dataset.name || '');
            }
        });
    }
    if (els.batchCompare) {
        els.batchCompare.addEventListener('click', (e) => {
            if (e.target === els.batchCompare) closeBatchCompare();
        });
        const closeBtn = document.getElementById('btnBatchCompareClose');
        if (closeBtn) closeBtn.addEventListener('click', closeBatchCompare);
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && els.batchCompare.classList.contains('is-open')) closeBatchCompare();
        });
    }

    /**
     * 重试本批失败的文件。
     * 后端 POST /api/restore/batch/{batch_id}/retry 早已实现，但界面上没有任何入口能触发它；
     * 这里补上入口，并**复用**当前进度卡与既有轮询：重置徽标 → 重新 pollBatchProgress，
     * 不新建第二套进度组件、不改后端重试逻辑（重试后状态回到 processing，failed 归零）。
     */
    function retryFailedBatch() {
        if (!currentBatchId) return;
        const batchId = currentBatchId;
        setBatchRetry(0);
        clearBatchResults();
        SeedVR2.api.post('/api/restore/batch/' + batchId + '/retry').then(() => {
            if (els.batchStatus) {
                els.batchStatus.className = 'sv-badge sv-badge-processing';
                els.batchStatus.textContent = tr('status.processing');
            }
            if (els.batchEta) els.batchEta.textContent = '';
            batchStartTime = Date.now();
            batchRunning = true;
            updateStartButton();
            SeedVR2.toast(tr('video.retrying'), 'info');
            pollBatchProgress(batchId);
        }).catch((err) => {
            console.warn('Batch retry failed:', err);
            SeedVR2.toast(tr('video.retry_failed') + ': ' + (err && err.message ? err.message : err), 'error', 8000);
        });
    }

    // 重置
    function resetRestore() {
        clearExternalPathFile();
        SeedVR2.resetRestore();
        taskRunning = false;
        batchRunning = false;
        updateStartButton();
        try { localStorage.removeItem('sv_restore_result'); } catch (e) {}
        stopBatchPoll();
        currentBatchId = null;
        setBatchRetry(0);
        clearBatchResults();
        scannedFiles = [];
        els.scanResults.innerHTML = '';
        els.folderPath.value = '';
        const draggedPath = document.getElementById('draggedFilePath');
        if (draggedPath) draggedPath.value = '';
        if (previewObjectUrl) {
            URL.revokeObjectURL(previewObjectUrl);
            previewObjectUrl = null;
        }
        resetResolutionState();
        updateStartButton();
    }

    // 高级参数展开 / 收起
    if (els.advToggle && els.advParams) {
        els.advToggle.addEventListener('click', () => {
            const open = els.advParams.classList.toggle('open');
            els.advToggle.classList.toggle('open', open);
            els.advToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
            // 展开后把入口滚到侧栏可视区顶部，否则新增内容全在折叠线以下、看起来像没反应
            if (open) {
                requestAnimationFrame(() => {
                    els.advToggle.scrollIntoView({ block: 'start', behavior: 'smooth' });
                });
            }
        });
    }

    els.btnStartRestore.addEventListener('click', () => {
        // 主按钮语义随模式切换：批量模式复用同一套 startBatch 流程，避免两套入口
        if (workMode === 'batch') { startBatch(); } else { startRestore(); }
    });
    // 窄屏主 CTA（B15）：与侧栏主按钮同一语义，只是位置在画布区
    const canvasCtaBtn = document.getElementById('btnStartRestoreCta');
    if (canvasCtaBtn) {
        canvasCtaBtn.addEventListener('click', () => {
            if (workMode === 'batch') { startBatch(); } else { startRestore(); }
        });
    }
    els.btnStartBatch.addEventListener('click', startBatch);
    if (document.getElementById('batchSize')) {
        document.getElementById('batchSize').addEventListener('change', normalizeBatchSize);
    }
    els.btnResetRestore.addEventListener('click', resetRestore);
    els.btnRestoreAgain.addEventListener('click', resetRestore);

    // ===== 分辨率 / 两倍模式 事件绑定 =====
    (function bindResolutionEvents() {
        const toggle = /** @type {HTMLInputElement|null} */ (document.getElementById('doubleResToggle'));
        const input = /** @type {HTMLInputElement|null} */ (document.getElementById('resolution'));
        if (!toggle || !input) return;

        // 初始状态同步 UI 提示
        syncResolutionUI({});

        // 用户切换开关
        toggle.addEventListener('change', () => {
            const autoOn = toggle.checked;
            // 切回两倍模式 + 当前已有媒体文件 → 立即自动填入
            if (autoOn && els.fileInput && els.fileInput.files && els.fileInput.files[0]) {
                const f = els.fileInput.files[0];
                if (f.type && f.type.startsWith('image/')) {
                    autoSetResolutionFromImage(f).catch(() => {});
                    return;
                }
                if (f.type && f.type.startsWith('video/')) {
                    autoSetResolutionFromVideo(f).catch(() => {});
                    return;
                }
            }
            // 否则仅刷新提示
            syncResolutionUI({});
            if (!autoOn) {
                // 切到自定义模式，不再认为当前值是"自动设置"的，之后用户输入不会再跳开关
                _resolutionLastAutoValue = null;
            }
        });

        // 用户手动输入分辨率：两倍模式下直接退出自动填充，以输入值为准
        input.addEventListener('input', () => {
            if (!toggle.checked) return; // 已是自定义模式，无需处理
            toggle.checked = false;
            _resolutionLastAutoValue = null;
            syncResolutionUI({});
            SeedVR2.toast(
                tr('status.switched_to_manual'),
                'info'
            );
        });
    })();

    // VRAM 预检 & 参数推荐
    // 模型或分辨率变化后旧推荐失效，避免把旧模型推荐套到新模型上
    const _invalidateRec = () => {
        lastRecommendation = null;
        const box = document.getElementById('vramRecommendResult');
        if (box) SvVisibility.hide(box);
    };
    document.getElementById('ditModel')?.addEventListener('change', _invalidateRec);
    document.getElementById('resolution')?.addEventListener('input', _invalidateRec);
    document.getElementById('btnVramRecommend')?.addEventListener('click', async () => {
        const ditModel = document.getElementById('ditModel').value;
        const resolution = parseInt(document.getElementById('resolution').value) || 960;
        const btn = document.getElementById('btnVramRecommend');
        const resultDiv = document.getElementById('vramRecommendResult');

        // 从 dit_model 解析模型名和精度 (如 "3b_fp16" → model="3b", precision="fp16"；
        // 多下划线精度如 "7b_int8_convrot" 按后缀枚举匹配，不能依赖 split)
        const modelName = ditModel.startsWith('7b_sharp_') ? '7b-sharp' : (ditModel.split('_')[0] || '3b');
        const shape = _vramEstimateShape();

        try {
            btn.disabled = true;
            btn.innerHTML = '<i class="bi bi-hourglass-split"></i> ' + tr('system.vram_estimating');

            const url = `/api/system/gpu/recommend-params?model_name=${encodeURIComponent(modelName)}&width=${shape.width}&height=${shape.height}&num_frames=${shape.numFrames}`;
            const resp = await SeedVR2.api.get(url);

            if (resp.success && resp.data) {
                const d = resp.data;
                lastRecommendation = d;

                document.getElementById('restoreRecPrecision').textContent = d.precision.toUpperCase();
                document.getElementById('restoreRecEstimated').textContent = `${d.estimated_vram_gb} GB / ${d.available_vram_gb} GB`;

                const riskEl = document.getElementById('restoreRecRisk');
                riskEl.textContent = d.risk;
                riskEl.className = 'sv-badge sv-text-xs ' + (d.risk === 'low' ? 'sv-badge-completed' : d.risk === 'medium' ? 'sv-badge-warning' : 'sv-badge-error');

                const warnDiv = document.getElementById('restoreRecWarning');
                const warnText = document.getElementById('restoreRecWarningText');
                if (d.warning) {
                    SvVisibility.show(warnDiv);
                    warnText.textContent = d.warning;
                } else {
                    SvVisibility.hide(warnDiv);
                }

                SvVisibility.show(resultDiv);
            }
        } catch (err) {
            console.error('VRAM recommend failed:', err);
        } finally {
            btn.disabled = false;
            btn.innerHTML = '<i class="bi bi-speedometer2"></i> '
                + tr('system.vram_tool_title');
        }
    });

    document.getElementById('btnApplyRecommend')?.addEventListener('click', () => {
        if (!lastRecommendation) return;
        const d = lastRecommendation;

        // 应用推荐精度到 ditModel 选择框
        const ditModelSelect = document.getElementById('ditModel');
        const currentVal = ditModelSelect.value;
        const modelPrefix = currentVal.includes('sharp') ? '7b_sharp' : currentVal.split('_')[0];
        const newModelVal = `${modelPrefix}_${d.precision}`;
        for (const opt of ditModelSelect.options) {
            if (opt.value === newModelVal) {
                ditModelSelect.value = newModelVal;
                break;
            }
        }

        // 两倍模式下用户主动"应用推荐参数"= 放弃自动计算 → 先切到自定义模式再应用
        (function exitDoubleModeIfActive() {
            const tg = /** @type {HTMLInputElement|null} */ (document.getElementById('doubleResToggle'));
            if (!tg || !tg.checked) return;
            tg.checked = false;
            syncResolutionUI({});
            SeedVR2.toast?.(
                tr('status.switched_by_vram_rec'),
                'info'
            );
        })();

        // 应用 BlockSwap 推荐值
        const blocksToSwapInput = document.getElementById('blocksToSwap');
        if (blocksToSwapInput) {
            blocksToSwapInput.value = d.blocks_to_swap;
        }

        // 应用 tile 大小到 encode/decode tile
        const encodeTileSize = document.getElementById('encodeTileSize');
        const decodeTileSize = document.getElementById('decodeTileSize');
        const encodeTileOverlap = document.getElementById('encodeTileOverlap');
        const decodeTileOverlap = document.getElementById('decodeTileOverlap');
        if (encodeTileSize) encodeTileSize.value = d.tile_size;
        if (decodeTileSize) decodeTileSize.value = d.tile_size;
        if (encodeTileOverlap) encodeTileOverlap.value = d.vram_tile_overlap;
        if (decodeTileOverlap) decodeTileOverlap.value = d.vram_tile_overlap;

        SeedVR2.toast(tr('restore.recommendations_applied'), 'success');
    });
    if (els.btnCancelRestore) {
        els.btnCancelRestore.addEventListener('click', cancelRestore);
    }
    if (els.btnCancelBatch) {
        els.btnCancelBatch.addEventListener('click', cancelBatch);
    }
    if (els.btnRetryBatch) {
        els.btnRetryBatch.addEventListener('click', retryFailedBatch);
    }

    // ===== 优化参数分组：点击 🔒/🔓 图标解锁 & 重新锁定 =====
    // B10：原先这里还有一套「委托到 document 的锁切换」实现，与下方 _setupLockToggles 并存，
    // 同一次点击会触发两套逻辑 + 两条 toast，且 CSS 只认 .is-unlocked。已删除重复实现，
    // 统一由 _setupLockToggles（可持久化解锁状态）承担，并改用 .is-unlocked 类名。

    // 键盘快捷键：Ctrl+Enter 开始修复，Esc 取消任务
    document.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
            // 弹窗打开时不从背景触发提交；单处理器 + isSubmitting 锁防重复
            if (document.querySelector('.sv-modal-overlay.show')) return;
            e.preventDefault();
            if (isTaskBusy()) return;
            // 判断当前模式：单文件或批量
            const activeTab = document.querySelector('.sv-mode-tab.active');
            const mode = activeTab ? activeTab.dataset.mode : 'single';
            if (mode === 'batch' && scannedFiles.length > 0 && !els.btnStartBatch.disabled) {
                startBatch();
            } else if (mode === 'single' && (els.fileInput.files.length > 0 || !!externalPathFile) && !els.btnStartRestore.disabled) {
                startRestore();
            }
        } else if (e.key === 'Escape') {
            // 浮层由统一 modal.js（栈顶分派）处理；这里只处理非 modal 的浮动帮助与批量取消
            if (document.querySelector('.sv-modal-overlay.show')) return; // 模态打开时不穿透触发取消任务
            var floatHelp = document.getElementById('floatHelp');
            if (floatHelp && floatHelp.classList.contains('sv-float-help--open')) {
                floatHelp.classList.remove('sv-float-help--open');
                var ht = document.getElementById('helpToggle');
                if (ht) ht.setAttribute('aria-expanded', 'false');
                return;
            }
            // 仅在抽屉关闭时把 ESC 留给批量取消确认（不自动取消，仍弹确认框）
            var sbCollapsed = !sv2BodyEl || sv2BodyEl.classList.contains('sv2-sb-collapsed');
            if (sbCollapsed && currentBatchId && els.batchProgressCard && SvVisibility.isVisible(els.batchProgressCard)) {
                cancelBatch();
            }
        }
    });

    // ===== 修复页参数分组：上锁 / 解锁交互 =====
    // 规则：每个 .sv-adv-locked-group 内含：
    //   - 一组 checkbox（初始 disabled，表示锁定时不可改）
    //   - 对应一组同名 hidden input（锁定时提交默认值）
    //   - 一个锁图标（.bi-lock-fill 或 .bi-unlock-fill）
    /**
     * 锁图标文案单点（F3）：title 与 data-tooltip 同步设置。
     * 只写 title 时样式化 tooltip（[data-tooltip]::before/after）不生效，
     * 两套实现各写一套文案正是「同一图标两种提示」的根因。
     * @param {Element} ic 锁图标元素
     * @param {boolean} unlocked 当前是否已解锁
     */
    function _setLockTooltip(ic, unlocked) {
        if (!ic || !ic.setAttribute) return;
        const text = unlocked ? tr('status.lock_hint_unlock') : tr('status.lock_hint_lock');
        ic.setAttribute('title', text);
        ic.setAttribute('data-tooltip', text);
        ic.setAttribute('aria-label', text);
    }

    function _toBool(v) { return v === true || v === 'true' || v === 1 || v === '1'; }
    function _groupHidden(group, name) {
        return group.querySelector('input[type="hidden"][name="' + CSS.escape(name) + '"]');
    }
    function _applyGroupLockState(group, unlocked) {
        const checkboxes = group.querySelectorAll('input[type="checkbox"]');
        const lockIcons = group.querySelectorAll('.bi-lock-fill, .bi-unlock-fill');
        group.classList.toggle('is-unlocked', unlocked);
        checkboxes.forEach((cb) => {
            cb.disabled = !unlocked;
            if (!unlocked) cb.checked = cb.dataset.lockDefault !== '0';
            const hid = _groupHidden(group, cb.name);
            if (hid) { hid.value = cb.checked ? 'true' : 'false'; hid.disabled = unlocked; }
        });
        group.querySelectorAll('input[type="hidden"]').forEach((hi) => {
            const paired = group.querySelector('input[type="checkbox"][name="' + CSS.escape(hi.name) + '"]');
            if (!paired) hi.disabled = false;
        });
        lockIcons.forEach((ic) => {
            ic.classList.toggle('bi-lock-fill', !unlocked);
            ic.classList.toggle('bi-unlock-fill', unlocked);
            _setLockTooltip(ic, unlocked);
        });
    }

    function _setupLockToggles() {
        const groups = document.querySelectorAll('.sv-adv-locked-group');
        groups.forEach((group) => {
            const lockIcons = group.querySelectorAll('.bi-lock-fill, .bi-unlock-fill');
            const checkboxes = group.querySelectorAll('input[type="checkbox"]');
            const hiddenInputs = group.querySelectorAll('input[type="hidden"]');
            if (lockIcons.length === 0) return;
            let groupKey = '';
            const firstCheckbox = checkboxes[0];
            const firstHidden = hiddenInputs[0];
            if (firstCheckbox && firstCheckbox.name) groupKey = firstCheckbox.name;
            else if (firstHidden && firstHidden.name) groupKey = firstHidden.name;
            if (!groupKey) return;

            checkboxes.forEach((cb) => {
                const hid = _groupHidden(group, cb.name);
                const def = hid ? _toBool(hid.value) : cb.checked;
                cb.dataset.lockDefault = def ? '1' : '0';
            });
            group.dataset.lockGroup = groupKey;

            lockIcons.forEach((icon) => {
                icon.style.cursor = 'pointer';
                icon.style.pointerEvents = 'auto';
                icon.setAttribute('role', 'button');
                icon.setAttribute('tabindex', '0');
                if (icon._lockBound) return;
                icon._lockBound = true;
                const trigger = (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const unlocked = !group.classList.contains('is-unlocked');
                    _applyGroupLockState(group, unlocked);
                    _queueSaveRestorePrefs(null, { [groupKey]: unlocked });
                    SeedVR2.toast(unlocked ? tr('status.optim_unlocked') : tr('status.optim_locked'), 'info');
                };
                icon.addEventListener('click', trigger);
                icon.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') trigger(e); });
            });
        });
    }

    // 根据 unlock_state dict 恢复分组解锁状态（必须在 setupLockToggles 之后调用，或内部兼容）
    function _applyUnlockState(unlockState) {
        if (!unlockState || typeof unlockState !== 'object') return;
        const groups = document.querySelectorAll('.sv-adv-locked-group');
        groups.forEach((group) => {
            const groupKey = group.dataset.lockGroup;
            if (!groupKey || !(groupKey in unlockState)) return;
            _applyGroupLockState(group, _toBool(unlockState[groupKey]));
        });
    }

    // ===== 收集当前修复页的所有表单值（按 name → value） =====
    // 只保存 JSON 可序列化基础类型，避免复杂对象入库
    function _collectRestoreFormValues() {
        const values = {};
        const inputs = document.querySelectorAll('#paramsSidebar [name]');
        inputs.forEach((input) => {
            const name = input.name;
            if (!name) return;
            // 用第一个非 disabled 的同 name 元素（避免 hidden 与 checkbox 同名冲突时，优先读当前"生效"的那个）
            if (input.disabled && input.type !== 'hidden') return;
            // 对于 hidden + checkbox 同名双写模式：只有当 checkbox disabled 时 hidden 才生效
            if (input.type === 'hidden') {
                const siblingCb = document.querySelector(`#paramsSidebar input[type="checkbox"][name="${CSS.escape(name)}"]`);
                if (siblingCb && !siblingCb.disabled) return; // 以 checkbox 为准
            }
                if (input.type === 'checkbox') {
                    values[name] = input.checked;
                } else if (input.type === 'hidden' && document.querySelector(`#paramsSidebar input[type="checkbox"][name="${CSS.escape(name)}"]`)) {
                    values[name] = _toBool(input.value);
            } else if (input.type === 'number' || input.type === 'range') {
                const parsed = parseFloat(input.value);
                values[name] = Number.isFinite(parsed) ? parsed : (input.value || '');
            } else if (input.tagName === 'SELECT') {
                values[name] = input.value;
            } else {
                values[name] = input.value;
            }
        });
        return values;
    }

    // ===== 加载保存的表单值并写回 DOM =====
    // 注意：必须只对"当前未被 autoSetResolutionFromImage 覆盖"的字段赋值（防覆盖上传图片后的联动值）
    function _applyRestoreFormValues(values) {
        if (!values || typeof values !== 'object') return;
        const inputs = document.querySelectorAll('#paramsSidebar [name]');
        const applied = new Set();
        inputs.forEach((input) => {
            const name = input.name;
            if (!name || applied.has(name)) return;
            if (!(name in values)) return;
            const saved = values[name];

            // hidden / checkbox 同名双写：统一按 checkbox 那一组的状态应用
            if (input.type === 'hidden') {
                const siblingCb = document.querySelector(`#paramsSidebar input[type="checkbox"][name="${CSS.escape(name)}"]`);
                if (siblingCb) return; // 由下面的 checkbox 分支处理
            }

            applied.add(name);
            try {
                if (input.type === 'checkbox') {
                    const cb = /** @type {HTMLInputElement} */ (input);
                    cb.checked = _toBool(saved);
                    const siblingHidden = document.querySelector(`#paramsSidebar input[type="hidden"][name="${CSS.escape(name)}"]`);
                    if (siblingHidden) siblingHidden.value = cb.checked ? 'true' : 'false';
                } else if (input.type === 'number' || input.type === 'range') {
                    const parsed = typeof saved === 'number' ? saved : parseFloat(String(saved));
                    if (Number.isFinite(parsed)) input.value = String(parsed);
                } else {
                    input.value = String(saved);
                }
            } catch (e) {
                console.debug(`应用修复页字段失败 ${name}:`, e);
            }
        });
    }

    // ===== 修复页偏好保存（统一入口：防抖 + 浅 merge + 容错） =====
    let _restoreSaveTimer = null;
    function _queueSaveRestorePrefs(valuesPatch, unlockStatePatch) {
        clearTimeout(_restoreSaveTimer);
        _restoreSaveTimer = setTimeout(async () => {
            try {
                // values 传 null 表示本次只存解锁状态
                const values = valuesPatch == null ? _collectRestoreFormValues() : valuesPatch;
                const payload = {};
                // 只在确实有变更字段时才传对应 key（后端 merge 语义）
                if (valuesPatch !== null) payload.values = values;
                if (unlockStatePatch != null) payload.unlock_state = unlockStatePatch;
                if (payload.values == null && payload.unlock_state == null) return;
                await SeedVR2.saveRestorePrefs(payload);
            } catch (e) {
                console.debug('保存修复页偏好失败（静默忽略）:', e);
            }
        }, 500);
    }

    // ===== 初始化：加载偏好 → 应用表单值 → 应用解锁状态 → 绑定事件 =====
    async function applyRestorePreferences() {
        try {
            // 1. 先建立锁交互（后续应用解锁状态依赖 DOM class）
            _setupLockToggles();

            // 2. 从后端加载快照
            const snapshot = await SeedVR2.loadRestorePrefs();

            // 3. 若新接口无历史，则回退到老 preferences 字段（一次性迁移兼容）
            let values = {};
            let unlockState = {};
            if (snapshot) {
                values = snapshot.values || {};
                unlockState = snapshot.unlock_state || {};
            }
            // 兼容迁移：如果新 dict 几乎为空，尝试从老的 default_* 填一些常用字段
            if (Object.keys(values).length === 0) {
                try {
                    const legacy = await SeedVR2.loadUserPreferences();
                    if (legacy) {
                        if (legacy.default_resolution != null) values.resolution = legacy.default_resolution;
                        if (legacy.default_seed != null && legacy.default_seed !== -1) values.seed = legacy.default_seed;
                        if (legacy.blocks_to_swap != null) values.blocks_to_swap = legacy.blocks_to_swap;
                        if (legacy.default_model) values.dit_model = legacy.default_model;
                        if (legacy.default_vae) values.vae_model = legacy.default_vae;
                        if (legacy.default_color_correction) values.color_correction = legacy.default_color_correction;
                        if (legacy.default_batch_size != null) values.batch_size = legacy.default_batch_size;
                        if (legacy.vae_tile_size != null) values.encode_tile_size = legacy.vae_tile_size;
                        // VAE 分块偏好（成本治理 P1-3）：历史死字段复活，迁移到表单 encode_tiled。
                        // 仅覆盖值为 false 的旧偏好（true 与表单锁定默认一致，避免无谓改写）
                        if (legacy.vae_tiling_enabled === false) values.encode_tiled = false;
                        if (legacy.default_max_resolution != null) values.max_resolution = legacy.default_max_resolution;
                    }
                } catch (_) { /* ignore legacy migration */ }
            }

            // 4. 应用表单值（先写值，再同步 UI）
            //    注意：不再用 localStorage 覆盖后端值（旧格式会悄悄恢复成非"默认"，造成输出格式错乱）。
            //    页面加载以"最后一次使用"的后端持久化值为准（auto-save 已持续写入后端）。
            _applyRestoreFormValues(values);

            // 5. 应用解锁状态（必须在 setup 之后）
            _applyUnlockState(unlockState);

            // 6. 最后同步分辨率提示 UI（此时已恢复用户上次的 double_res 勾选值）
            //    注意：只有当用户未上传文件（没有 width/height 元数据）时才做默认同步，
            //    防止 autoSetResolutionFromImage 已经设置过的联动值被默认逻辑覆盖。
            const toggle = document.getElementById('doubleResToggle');
            const hasUploaded = toggle && (SvVisibility.isVisible(document.getElementById('imagePreviewContainer'))
                || SvVisibility.isVisible(document.getElementById('restoreFileInfo')));
            if (!hasUploaded) {
                syncResolutionUI({});
            }

            // 7. VAE 分块生效档位提示（成本治理 P1-3）：按当前可用显存展示引擎推荐档位
            _showVaeTilingTierHint();

        } catch (e) {
            console.debug('应用修复页偏好失败:', e);
        }
    }

    /**
     * @function _showVaeTilingTierHint
     * @description 调用 recommend-params 按当前可用显存（mem_get_info）展示
     *              VAE 分块推荐档位，让「当前生效值」在 UI 可见（引擎侧
     *              tiled VAE 默认开启 + auto_tile_size 自动适配 + OOM 回退）。
     *              获取失败静默跳过，不影响页面功能。
     */
    async function _showVaeTilingTierHint() {
        const el = document.getElementById('vaeTilingTierHint');
        if (!el || !SeedVR2 || !SeedVR2.api || typeof SeedVR2.api.get !== 'function') return;
        try {
            const ditModel = document.querySelector('#paramsSidebar [name="dit_model"]')?.value || '3b_fp16';
            const modelName = ditModel.includes('sharp') ? '7b-sharp' : String(ditModel).split('_')[0];
            const resInput = document.getElementById('resolution');
            const shape = _vramEstimateShape();
            const resp = await SeedVR2.api.get(
                '/api/system/gpu/recommend-params?model_name=' + encodeURIComponent(modelName)
                + '&width=' + shape.width + '&height=' + shape.height + '&num_frames=' + shape.numFrames
            );
            const rec = (resp && resp.success && resp.data) ? resp.data : null;
            if (!rec) return;
            const tpl = tr('restore.vae_tiling_tier_hint');
            el.textContent = String(tpl)
                .replace('{gb}', rec.available_vram_gb)
                .replace('{size}', rec.tile_size)
                .replace('{overlap}', rec.vram_tile_overlap);
        } catch (e) {
            console.debug('VAE 分块档位提示获取失败（静默忽略）:', e);
        }
    }

    // 启动加载（DOMContentLoaded 之后脚本位于 body 末尾，所以 DOM 已就绪，直接调用）
    applyRestorePreferences();
    bindCompileToggles();
    refreshCompileToggles();
    fetchUploadLimits();

    // ===== 恢复上次修复会话（跨页面持久化） =====
    if (typeof SeedVR2 !== 'undefined' && typeof SeedVR2.restoreRestoreSession === 'function') {
        SeedVR2.restoreRestoreSession();
    }

    // ===== 参数变更 → 自动保存（防抖 500ms，采用 merge 增量保存） =====
    function _bindAutoSaveListeners() {
        const sidebar = document.getElementById('paramsSidebar');
        if (!sidebar) return;
        const handler = () => _queueSaveRestorePrefs(null, null);
        const inputs = sidebar.querySelectorAll('input, select, textarea');
        inputs.forEach((el) => {
            el.addEventListener('input', handler);
            el.addEventListener('change', handler);
        });
    }
    _bindAutoSaveListeners();

    // ===== 保存到默认设置 / 重置为默认值 =====
    // "保存为默认" - 将所有当前表单值保存到 localStorage + 后端 preferences
    const btnSaveAsDefault = document.getElementById('btnSaveAsDefault');
    if (btnSaveAsDefault) {
        btnSaveAsDefault.addEventListener('click', async () => {
            try {
                const values = _collectRestoreFormValues();
                const saved = await SeedVR2.saveRestorePrefs({ defaults: values, replace_defaults: true });
                if (!saved) throw new Error(tr('restore.defaults_save_failed'));
                try { localStorage.setItem('seedvr2_restore_defaults', JSON.stringify(saved.defaults || values)); } catch (e) { /* 镜像失败不影响后端已保存事实 */ }
                SeedVR2.toast(tr('restore.defaults_saved'), 'success');
            } catch (e) {
                SeedVR2.toast(tr('restore.defaults_save_failed') + ': ' + (e && e.message ? e.message : e), 'error');
            }
        });
    }

    // "重置为默认值" - 从 localStorage 加载默认值并应用到表单
    const btnResetToDefault = document.getElementById('btnResetToDefault');
    if (btnResetToDefault) {
        btnResetToDefault.addEventListener('click', async () => {
            const ok = await SeedVR2.confirmAsync(
                tr('restore.reset_confirm_title'),
                tr('restore.reset_confirm_msg'),
                { danger: true }
            );
            if (!ok) return;

            try {
                // D7：优先从后端 restore-preferences.defaults 读取，localStorage 仅作离线兜底
                const snapshot = await SeedVR2.loadRestorePrefs();
                const values = (snapshot && snapshot.defaults && Object.keys(snapshot.defaults).length)
                    ? snapshot.defaults
                    : JSON.parse(localStorage.getItem('seedvr2_restore_defaults') || 'null');
                if (values && Object.keys(values).length) {
                    _applyRestoreFormValues(values);
                    const saved = await SeedVR2.saveRestorePrefs({ values });
                    if (!saved) throw new Error(tr('restore.defaults_reset_failed'));
                    SeedVR2.toast(tr('restore.defaults_reset_done'), 'success');
                } else {
                    SeedVR2.toast(tr('restore.defaults_none_saved'), 'warning');
                }
            } catch (e) {
                SeedVR2.toast(tr('restore.defaults_reset_failed') + ': ' + (e && e.message ? e.message : e), 'error');
            }
        });
    }

    // 模式切换标签（单文件/批量）+ URL hash 同步（重构：顶部工具条 + sv-mode-tab-pane）
    function switchMode(mode) {
        workMode = mode === 'batch' ? 'batch' : 'single';
        if (workMode === 'batch' && externalPathFile) clearExternalPathFile();

        // 切换 mode-tab 的 active 状态
        document.querySelectorAll('.sv-mode-tab').forEach(function(tab) {
            tab.classList.toggle('active', tab.dataset.mode === mode);
            tab.setAttribute('aria-selected', tab.dataset.mode === mode ? 'true' : 'false');
        });

        // 显示/隐藏对应的模式面板（sv-mode-tab-pane.active）
        document.querySelectorAll('[data-mode-pane]').forEach(function(pane) {
            pane.classList.toggle('active', pane.dataset.modePane === mode);
        });

        // 批量路径行工具条（内嵌主区顶部）
        var batchToolbar = document.getElementById('batchToolbar');
        if (batchToolbar) SvVisibility.set(batchToolbar, mode === 'batch', 'flex');

        // 画布工具条只服务于单文件画布：批量模式下清除/对比/缩放/下载均为死控件，
        // 且「未上传」徽标语义错误，直接隐藏整行减少噪声
        var canvasToolbar = document.getElementById('canvasToolbar');
        if (canvasToolbar) SvVisibility.set(canvasToolbar, mode !== 'batch', 'flex');

        // 侧栏主按钮的标签与提示随模式重算
        if (typeof updateStartButton === 'function') updateStartButton();

        // 更新 URL hash
        history.replaceState(null, '', '#' + mode);
    }

    // 参数面板：桌面为内联侧栏，≤1100px 为右侧覆盖式抽屉。
    // 两种形态共用同一套状态类（sv2-sb-collapsed）与同一个恢复入口（#btnRestoreSidebar），
    // 不新建第二套开关。
    var btnToggleParams = document.getElementById('btnToggleParams');
    var paramsSidebarEl = document.getElementById('paramsSidebar');
    var sv2BodyEl = document.getElementById('sv2Body');
    var sbRestoreBtn = document.getElementById('btnRestoreSidebar');
    var paramsBackdrop = document.getElementById('paramsBackdrop');
    var drawerQuery = window.matchMedia('(max-width: 1100px)');

    function isDrawerMode() {
        return drawerQuery.matches;
    }

    function setParamsCollapsed(collapsed) {
        const drawerOpen = isDrawerMode() && !collapsed;
        if (sv2BodyEl) {
            sv2BodyEl.classList.toggle('sv2-sb-collapsed', collapsed);
            // 抽屉展开显式态：CSS 首屏无需等待 JS 即保持收起态，仅此状态类触发 CTA 收起/抽屉显示
            sv2BodyEl.classList.toggle('sv2-sb-drawer-open', drawerOpen);
        }
        if (paramsSidebarEl) paramsSidebarEl.classList.toggle('collapsed', collapsed);
        if (sbRestoreBtn) SvVisibility.set(sbRestoreBtn, collapsed, 'flex');
        var label = collapsed
            ? tr('restore.expand_params')
            : tr('restore.collapse_params');
        if (btnToggleParams) {
            btnToggleParams.setAttribute('aria-label', label);
            btnToggleParams.setAttribute('title', label);
            btnToggleParams.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
        }
        var icon = document.getElementById('paramCollapseIcon');
        if (icon) icon.className = collapsed ? 'bi bi-chevron-double-right' : 'bi bi-chevron-double-left';

        // 抽屉形态：遮罩跟随显隐；收起时侧栏 inert + aria-hidden 移出可访问性树/焦点顺序，
        // 展开时锁定背景滚动（§6 移动端专项）；桌面形态恒为非 inert、不锁滚动
        if (paramsBackdrop) {
            paramsBackdrop.classList.toggle('visible', drawerOpen);
        }
        if (paramsSidebarEl) {
            paramsSidebarEl.setAttribute('aria-hidden', (isDrawerMode() && collapsed) ? 'true' : 'false');
            if ('inert' in paramsSidebarEl) paramsSidebarEl.inert = isDrawerMode() && collapsed;
        }
        document.body.classList.toggle('sv-drawer-open', drawerOpen);
        if (isDrawerMode() && collapsed && sbRestoreBtn && document.activeElement === paramsSidebarEl) {
            sbRestoreBtn.focus();
        }
    }

    if (btnToggleParams && paramsSidebarEl) {
        btnToggleParams.addEventListener('click', function () {
            setParamsCollapsed(!(sv2BodyEl ? sv2BodyEl.classList.contains('sv2-sb-collapsed') : paramsSidebarEl.classList.contains('collapsed')));
        });
    }
    if (sbRestoreBtn) {
        sbRestoreBtn.addEventListener('click', function () { setParamsCollapsed(false); });
    }
    if (paramsBackdrop) {
        paramsBackdrop.addEventListener('click', function () { setParamsCollapsed(true); });
    }
    // Esc 关闭抽屉（仅抽屉形态且当前展开时拦截，否则交给既有的模态/帮助面板处理链）
    document.addEventListener('keydown', function (e) {
        if (e.key !== 'Escape' || !isDrawerMode()) return;
        if (!sv2BodyEl || sv2BodyEl.classList.contains('sv2-sb-collapsed')) return;
        setParamsCollapsed(true);
        e.stopPropagation();
    });
    // 初始形态：窄屏默认收起，避免参数面板盖死画布；跨断点时重设
    function applyViewportDefault() {
        setParamsCollapsed(isDrawerMode());
    }
    applyViewportDefault();
    if (typeof drawerQuery.addEventListener === 'function') {
        drawerQuery.addEventListener('change', applyViewportDefault);
    } else if (typeof drawerQuery.addListener === 'function') {
        drawerQuery.addListener(applyViewportDefault); // Safari < 14 兼容
    }

    // 画布工具条：一体化操作（对比模式切换 / 清除 / 替换 / 下载兜底 / 文件名显示）
    function bindCanvasToolbar() {
        var dl = document.getElementById('btnDownload');
        if (dl) dl.addEventListener('click', function (e) {
            if (dl.hasAttribute('disabled')) { e.preventDefault(); return; }
            var b = document.getElementById('btnDownload');
            if (b && b.href && b.href !== '#') return; // href 已由 app.js 绑定产物地址
        });

        // 对比模式开关：图片结果在「对比查看器」与「单图结果」之间切换；视频结果在「视频对比」与「单视频」之间切换
        var cmp = document.getElementById('btnCanvasCompare');
        var compareCard = document.getElementById('compareCard');
        var plainViewer = document.getElementById('plainViewer');
        var videoCompareCard = document.getElementById('videoCompareCard');
        var videoPlainViewer = document.getElementById('videoPlainViewer');
        var compareModeOn = true;
        if (cmp && compareCard && plainViewer) {
            cmp.addEventListener('click', function () {
                if (cmp.hasAttribute('disabled')) return;
                compareModeOn = !compareModeOn;
                var videoActive = videoCompareCard && SvVisibility.isVisible(videoCompareCard);
                if (videoActive) {
                    // 视频结果：对比查看器 ⇄ 单视频查看器
                    if (videoCompareCard) SvVisibility.set(videoCompareCard, compareModeOn);
                    if (videoPlainViewer) SvVisibility.set(videoPlainViewer, !compareModeOn, 'flex');
                    cmp.classList.toggle('active', compareModeOn);
                    var vV = null;
                    if (compareModeOn && typeof window.getActiveVideoCompareSlider === 'function') {
                        try { vV = window.getActiveVideoCompareSlider(); } catch(e) {}
                    }
                    if (vV) try { vV._resetView && vV._resetView(); } catch(e) {}
                } else {
                    SvVisibility.set(compareCard, compareModeOn);
                    SvVisibility.set(plainViewer, !compareModeOn, 'flex');
                    cmp.classList.toggle('active', compareModeOn);
                }
                // 记住对比模式偏好
                try {
                    const _cur = JSON.parse(localStorage.getItem('sv_view_prefs') || '{}');
                    _cur.compare = compareModeOn;
                    localStorage.setItem('sv_view_prefs', JSON.stringify(_cur));
                } catch(e) {}
            });
        }

        // 放大镜开关：预览阶段作用于预览查看器，结果阶段作用于对比查看器
        var mgBtn = document.getElementById('btnMagnifier');
        if (mgBtn) {
            mgBtn.addEventListener('click', function () {
                if (mgBtn.hasAttribute('disabled')) return;
                var resultCardEl = document.getElementById('resultCard');
                var inResult = resultCardEl && SvVisibility.isVisible(resultCardEl);
                var viewer = null;
                if (inResult && SeedVR2.getActiveCompareSlider) viewer = SeedVR2.getActiveCompareSlider();
                if (!inResult && SeedVR2.getActivePreviewViewer) viewer = SeedVR2.getActivePreviewViewer();
                if (!viewer || typeof viewer.setMagnifier !== 'function') return;
                var turnOn = !viewer.magnifierOn;
                viewer.setMagnifier(turnOn);
                mgBtn.classList.toggle('active', turnOn);
            });
        }

        // 清除：委托到预览区清除按钮
        var clearBtn = document.getElementById('btnCanvasClear');
        var clearImg = document.getElementById('btnClearImage');
        if (clearBtn && clearImg) {
            clearBtn.addEventListener('click', function () {
                clearImg.click();
                var tbf = document.getElementById('tbFileName');
                if (tbf) { SvVisibility.hide(tbf); tbf.textContent = ''; }
            });
        }

        // 替换：直接唤起文件选择（走既有 onFileSelected 流程）
        var repBtn = document.getElementById('btnCanvasReplace');
        var fileInputEl = document.getElementById('restoreFileInput');
        if (repBtn && fileInputEl) {
            repBtn.addEventListener('click', function () { fileInputEl.click(); });
        }

        // 文件名显示：选择文件后更新工具条文件名
        if (fileInputEl) {
            fileInputEl.addEventListener('change', function () {
                var tbf = document.getElementById('tbFileName');
                if (tbf && fileInputEl.files && fileInputEl.files[0]) {
                    tbf.textContent = fileInputEl.files[0].name;
                    SvVisibility.show(tbf);
                }
            });
        }
    }
    bindCanvasToolbar();

    // ===== 参数方案预设（D7：后端 restore-preferences.presets 单源，localStorage 仅兼容镜像） =====
    (function initPresets() {
        const PRESET_KEY = 'sv_restore_presets';
        const sel = document.getElementById('presetSelect');
        const btnSave = document.getElementById('btnPresetSave');
        const btnDel = document.getElementById('btnPresetDelete');
        if (!sel || !btnSave) return;
        let presets = [];
        const loadPresets = () => { try { return JSON.parse(localStorage.getItem(PRESET_KEY) || '[]'); } catch(e) { return []; } };
        const savePresets = (list) => {
            presets = list;
            try { localStorage.setItem(PRESET_KEY, JSON.stringify(list)); } catch(e) {}
            // 后端持久化（失败不阻塞本地交互）
            SeedVR2.saveRestorePrefs({ presets: list }).then((ok) => { if (!ok) console.warn('preset backend sync failed'); }).catch(() => {});
        };
        const renderSelect = () => {
            sel.innerHTML = '<option value="">' + SeedVR2.escapeHtml(tr('restore.preset_placeholder')) + '</option>' +
                presets.map((p, i) => `<option value="${i}">${SeedVR2.escapeHtml(p.name)}</option>`).join('');
            if (btnDel) btnDel.disabled = true;
        };
        // 启动从后端单源拉取预设，覆盖 localStorage 镜像
        SeedVR2.loadRestorePrefs().then((snap) => {
            if (snap && Array.isArray(snap.presets)) {
                presets = snap.presets;
                try { localStorage.setItem(PRESET_KEY, JSON.stringify(presets)); } catch(e) {}
                renderSelect();
            }
        }).catch(() => { presets = loadPresets(); renderSelect(); });
        presets = loadPresets();
        renderSelect();
        btnSave.addEventListener('click', async () => {
            const name = await SeedVR2.promptAsync(
                tr('restore.preset_name_title'),
                tr('restore.preset_name_default').replace('{n}', String(presets.length + 1))
            );
            if (!name) return;
            const list = presets.slice();
            list.push({ name, values: _collectRestoreFormValues() });
            savePresets(list);
            renderSelect();
            sel.value = String(list.length - 1);
            if (btnDel) btnDel.disabled = false;
            SeedVR2.toast(tr('restore.preset_saved').replace('{name}', name), 'success');
        });
        sel.addEventListener('change', () => {
            const idx = sel.value;
            const p = idx !== '' ? presets[Number(idx)] : null;
            if (btnDel) btnDel.disabled = !p;
            if (!p) return;
            _applyRestoreFormValues(p.values);
            if (typeof syncResolutionUI === 'function') { try { syncResolutionUI(); } catch(e) {} }
            SeedVR2.toast(tr('restore.preset_applied').replace('{name}', p.name), 'success');
        });
        if (btnDel) {
            btnDel.addEventListener('click', () => {
                const idx = sel.value;
                if (idx === '' || !presets[Number(idx)]) return;
                const name = presets[Number(idx)].name;
                const list = presets.slice();
                list.splice(Number(idx), 1);
                savePresets(list);
                renderSelect();
                SeedVR2.toast(tr('restore.preset_deleted').replace('{name}', name), 'success');
            });
        }
    })();

    // ===== 拖入文件夹 → 自动切批量模式并打开目录选择（浏览器限制无法直接读绝对路径） =====
    (function bindFolderDrop() {
        const dzEl = document.getElementById('restoreUploadZone');
        if (!dzEl) return;
        dzEl.addEventListener('drop', (e) => {
            let hasDir = false;
            try {
                const items = e.dataTransfer && e.dataTransfer.items;
                if (items && items.length) {
                    for (let i = 0; i < items.length; i++) {
                        const entry = items[i].webkitGetAsEntry && items[i].webkitGetAsEntry();
                        if (entry && entry.isDirectory) { hasDir = true; break; }
                    }
                }
            } catch (err) { /* 忽略 */ }
            if (!hasDir) return; // 单文件走原有上传流程
            e.preventDefault();
            e.stopImmediatePropagation(); // 阻断 setupUploadZone 的单文件处理
            if (typeof switchMode === 'function') switchMode('batch');
            SeedVR2.toast(tr('restore.switched_batch_dir'), 'info');
            SeedVR2.openDirBrowser('', (path) => {
                const fp = document.getElementById('folderPath');
                if (fp && path) fp.value = path;
            });
        }, true); // capture 阶段优先于 setupUploadZone 的单文件处理
    })();

    document.querySelectorAll('.sv-mode-tab').forEach(tab => {
        tab.addEventListener('click', () => switchMode(tab.dataset.mode));
    });

    // 从 URL hash 恢复模式，默认 single；hash 外部变化（前进后退/锚点）同步模式
    switchMode(location.hash === '#batch' ? 'batch' : 'single');
    window.addEventListener('hashchange', () => {
        const target = location.hash === '#batch' ? 'batch' : 'single';
        if (target !== workMode) switchMode(target);
    });

    // ===== 画布空态的「最近任务」条 =====
    // 全部复用既有能力：首页同一个 /api/system/history 接口、历史记录页同一套卡片视觉、
    // 同闭包里已有的 _applyRestoreFormValues。此前后端每条记录都存了 parameters，
    // 但前端从来没有「把上次参数载回工作台」的入口，这里补上这个入口而非新造一套。
    (function initCanvasRecentTasks() {
        const wrap = document.getElementById('canvasRecentTasks');
        const grid = document.getElementById('canvasRecentGrid');
        if (!wrap || !grid) return;

        /** 解析历史记录里的 parameters（可能是 JSON 字符串，也可能已是对象） */
        function parseRecordParams(raw) {
            if (!raw) return null;
            if (typeof raw === 'object') return raw;
            try {
                const parsed = JSON.parse(raw);
                return parsed && typeof parsed === 'object' ? parsed : null;
            } catch (e) {
                return null;
            }
        }

        function cardHtml(r) {
            const isImage = r.task_type !== 'video';
            const canApply = !!parseRecordParams(r.parameters);
            const thumb = (isImage && r.status === 'completed' && r.output_file)
                ? `<img src="/api/system/history/${encodeURIComponent(r.id)}/thumb" alt="" loading="lazy">`
                : `<i class="bi ${isImage ? 'bi-image' : 'bi-camera-video'}" aria-hidden="true"></i>`;
            const name = SeedVR2.escapeHtml(SeedVR2.displayFileName(r));
            const statusText = (I['status.' + r.status] || r.status);
            return `<button type="button" class="sv2-recent-card sv-history-card" data-id="${r.id}"
                        ${canApply ? '' : 'disabled'}
                        title="${canApply ? tr('restore.recent_params_apply') : tr('restore.recent_params_none')}">
                        <span class="sv-history-card-thumb sv2-recent-thumb">${thumb}</span>
                        <span class="sv2-recent-body">
                            <span class="sv2-recent-name" title="${name}">${name}</span>
                            <span class="sv2-recent-meta">
                                <span class="sv-badge sv-badge-${r.status === 'completed' ? 'completed' : (r.status === 'failed' ? 'failed' : 'pending')}">${SeedVR2.escapeHtml(statusText)}</span>
                                <span class="sv2-recent-time">${SeedVR2.formatTimestamp(r.created_at)}</span>
                            </span>
                        </span>
                    </button>`;
        }

        /** 首次加载时按 id 缓存记录，点击载入直接本地取（不再多打一次列表请求） */
        const recordsById = new Map();

        grid.addEventListener('click', (e) => {
            const card = e.target.closest('.sv2-recent-card');
            if (!card || card.disabled) return;
            const rec = recordsById.get(card.dataset.id || '');
            const values = rec && parseRecordParams(rec.parameters);
            if (!values) {
                SeedVR2.toast(tr('restore.recent_params_none'), 'warning');
                return;
            }
            _applyRestoreFormValues(values);
            SeedVR2.toast(tr('restore.recent_params_applied'), 'success');
        });

        (async function load() {
            try {
                const data = await SeedVR2.api.get('/api/system/history?page=1&page_size=4');
                const records = (data && data.records) || [];
                if (!records.length) return;   // 零历史：整块保持 hidden，落区仍是唯一焦点
                records.slice(0, 4).forEach((r) => recordsById.set(String(r.id), r));
                grid.innerHTML = records.slice(0, 4).map(cardHtml).join('');
                // 产物被清理时缩略图 404 会显示破图，降级为类型图标
                SeedVR2.guardBrokenThumbs(grid, 'bi-image');
                wrap.hidden = false;
            } catch (e) {
                // 服务未就绪或历史库不可用：静默保持隐藏，不给空态添噪
                console.debug('画布最近任务加载跳过:', e);
            }
        })();
    })();

    // ===== 浮动帮助交互（Canvas v3.1） =====
    (function() {
        var floatHelp = document.getElementById('floatHelp');
        var helpToggle = document.getElementById('helpToggle');
        var helpClose = document.getElementById('helpClose');

        if (helpToggle && floatHelp) {
            helpToggle.addEventListener('click', function(e) {
                e.stopPropagation();
                var isOpen = floatHelp.classList.toggle('sv-float-help--open');
                helpToggle.setAttribute('aria-expanded', String(isOpen));
            });
        }

        if (helpClose && floatHelp) {
            helpClose.addEventListener('click', function(e) {
                e.stopPropagation();
                floatHelp.classList.remove('sv-float-help--open');
                if (helpToggle) helpToggle.setAttribute('aria-expanded', 'false');
            });
        }

        // 点击外部关闭
        document.addEventListener('click', function(e) {
            if (floatHelp && !floatHelp.contains(e.target)) {
                floatHelp.classList.remove('sv-float-help--open');
                if (helpToggle) helpToggle.setAttribute('aria-expanded', 'false');
            }
        });
    })();
});
