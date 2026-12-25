/* components/progress.js — 单任务 SSE 进度 / 结果展示 / 并发护栏 / 重置修复页
 * E1/E2：自 app.js 原样拆出的模块（加载顺序由 templates/base.html 的 defer 顺序保证）。
 */
(function () {
    'use strict';
    const Core = window.SeedVR2Core = window.SeedVR2Core || {};
    const Components = window.SeedVR2Components = window.SeedVR2Components || {};
    const { t } = Core.i18n;
    const { api } = Core;
    const { toast } = Components.toast;
    const { formatDuration } = Core.format;

    // ===== SSE 统一修复进度 =====
    /**
     * @var {EventSource|null} currentRestoreEventSource
     * @description 当前修复任务的SSE进度连接实例
     * @private
     */
    let currentRestoreEventSource = null;
    /** @var {boolean} _restoreSessionCleared - 标记会话已被清除，防止 beforeunload 重新保存 */
    let _restoreSessionCleared = false;

    /**
     * @var {boolean} _restoreTaskActive
     * @description 是否有未终结的修复任务（并发护栏 P0-4：禁止重复提交覆盖进行中的任务）
     * @private
     */
    let _restoreTaskActive = false;

    /**
     * @var {string|null} _restoreActiveTaskId
     * @description 当前进行中任务的 ID；同一 ID 的重连放行，不同 ID 的提交拒绝
     * @private
     */
    let _restoreActiveTaskId = null;

    /**
     * @function _setRestoreTaskActive
     * @description 统一维护「任务进行中」状态并向页面广播事件（页面据此禁用重复提交）
     * @param {boolean} active
     * @param {string} [taskId]
     * @returns {void}
     * @private
     */
    function _setRestoreTaskActive(active, taskId) {
        if (active) {
            if (taskId) _restoreActiveTaskId = taskId;
        } else {
            _restoreActiveTaskId = null;
        }
        if (_restoreTaskActive === !!active) return;
        _restoreTaskActive = !!active;
        try {
            document.dispatchEvent(new CustomEvent(active ? 'sv:restore-task-start' : 'sv:restore-task-end'));
        } catch (e) { /* 事件广播失败不影响主流程 */ }
    }

    /**
     * @function isRestoreTaskActive
     * @description 供页面判断是否有修复任务在进行中
     * @returns {boolean}
     */
    function isRestoreTaskActive() { return _restoreTaskActive; }

    /**
     * @function releaseRestoreTaskGuard
     * @description 页面主动释放并发护栏（用户取消任务且前端已清理时调用）
     * @returns {void}
     */
    function releaseRestoreTaskGuard() { _setRestoreTaskActive(false); }

    /**
     * @function startRestoreProgressSSE
     * @description 启动修复任务进度SSE监听，实时更新进度条、FPS、阶段、预估剩余时间等UI
     * @param {string} taskId - 修复任务ID
     * @param {string} taskType - 任务类型：'video' 或 'image'
     * @returns {void}
     */

    /**
     * @function saveRestoreSession
     * @description Save current restore page state snapshot to localStorage, called on page unload
     * and periodically during progress—so switching pages and coming back restores everything.
     * @param {Object} overrides - Fields to override in the saved snapshot
     * @returns {void}
     */
    /**
     * @function saveRestoreSession
     * @description 兼容旧导出的空实现（跨页文件/任务快照已废弃，避免卸载时无效 localStorage 写入）
     */
    function saveRestoreSession() { /* compatibility no-op */ }

    /**
     * @function restoreRestoreSession
     * @description 清理历史版本遗留的 sv_restore_session 键，不恢复已失效任务。
     * @returns {Promise<void>}
     */
    async function restoreRestoreSession() {
        try { localStorage.removeItem('sv_restore_session'); } catch (e) { /* ignore */ }
    }

    /** @var {number} _restoreSseRetryCount SSE重连计数 */
    let _restoreSseRetryCount = 0;
    const _restoreSseMaxRetries = 20;
    let _activeSseCleanup = null;

    function closeActiveRestoreStream() {
        if (_activeSseCleanup) {
            const fn = _activeSseCleanup;
            _activeSseCleanup = null;
            try { fn(); } catch (e) { /* ignore */ }
        }
    }

    function startRestoreProgressSSE(taskId, taskType) {
        if (_restoreTaskActive && _restoreActiveTaskId && _restoreActiveTaskId !== taskId) {
            toast(t('restore.task_running'), 'warning', 6000);
            return false;
        }
        closeActiveRestoreStream();
        _setRestoreTaskActive(true, taskId);
        if (window.__seedvr2Shell && typeof window.__seedvr2Shell.onTaskStart === 'function') {
            window.__seedvr2Shell.onTaskStart();
        }
        if (typeof window !== 'undefined' && window.currentTaskId !== undefined) {
            window.currentTaskId = taskId;
        }

        const progressBar = document.getElementById('progressBar');
        const progressText = document.getElementById('progressText');
        const progressPct = document.getElementById('progressPct');
        const progressFrames = document.getElementById('progressFrames');
        const progressEta = document.getElementById('progressEta');
        const progressDetail = document.getElementById('progressDetail');
        const progressFps = document.getElementById('progressFps');
        const progressStage = document.getElementById('progressStage');
        const taskStatus = document.getElementById('taskStatus');

        const es = new EventSource(`/api/restore/${encodeURIComponent(taskId)}/progress`);
        currentRestoreEventSource = es;

        const startTime = Date.now();
        let lastFrame = 0;
        let lastFrameTime = Date.now();
        const typeLabel = taskType === 'video' ? t('history.video') : t('history.image');
        let taskFinished = false;
        let cancelledLocal = false;
        let retryTimer = null;
        let zeroProgressStart = Date.now();
        const ZERO_STUCK_THRESHOLD_MS = 180000;
        let lastProgressValue = 0;
        let lastProgressChangeTime = Date.now();
        const PROGRESS_STUCK_THRESHOLD_MS = 300000;
        let stuckWarned = false;

        let _pendingProgressData = null;
        let _progressRafId = 0;
        const _cancelPendingPaint = () => {
            if (_progressRafId) { cancelAnimationFrame(_progressRafId); _progressRafId = 0; }
            _pendingProgressData = null;
        };
        const paintProgressFrame = (data) => {
            if (progressBar) {
                progressBar.style.transform = `scaleX(${data.progress / 100})`;
                progressBar.setAttribute('aria-valuenow', Math.round(data.progress));
                if (data.progress >= 100) {
                    progressBar.classList.remove('animated');
                    progressBar.classList.add('bg-success');
                }
            }
            if (progressPct) progressPct.textContent = `${Math.round(data.progress)}%`;
            if (progressFrames) {
                if (taskType === 'video' && data.total_frames) {
                    progressFrames.textContent = t('restore.frames_progress', { current: data.current_frame, total: data.total_frames });
                } else if (taskType === 'image' && data.message) {
                    progressFrames.textContent = data.message;
                } else {
                    progressFrames.textContent = '';
                }
            }
            if (progressEta) {
                if (data.progress > 2 && data.progress < 99) {
                    const elapsed = (Date.now() - startTime) / 1000;
                    const eta = (elapsed / data.progress) * (100 - data.progress);
                    progressEta.textContent = eta > 5 ? t('restore.eta_approx', { eta: formatDuration(eta) }) : t('restore.completing_soon');
                } else {
                    progressEta.textContent = '';
                }
            }
            if (progressDetail && taskType === 'video' && data.current_frame) {
                SvVisibility.show(progressDetail);
                const now = Date.now();
                const framesDelta = (data.current_frame || 0) - lastFrame;
                const timeDelta = (now - lastFrameTime) / 1000;
                if (framesDelta > 0 && timeDelta > 0.5) {
                    if (progressFps) progressFps.textContent = `${(framesDelta / timeDelta).toFixed(1)} fps`;
                    lastFrame = data.current_frame;
                    lastFrameTime = now;
                }
                if (progressStage) {
                    const progress = data.progress || 0;
                    if (progress < 10) progressStage.textContent = t('restore.stage_encoding');
                    else if (progress < 85) progressStage.textContent = t('restore.stage_denoising');
                    else progressStage.textContent = t('restore.stage_decoding');
                }
            }
            if (progressDetail && taskType === 'image' && data.message) {
                SvVisibility.show(progressDetail);
                if (progressStage) progressStage.textContent = data.message;
            }
            if (progressText) {
                const statusTexts = {
                    pending: t('status.pending'),
                    processing: `${t('restore.processing')} (${data.progress}%)`,
                };
                progressText.textContent = statusTexts[data.status] || t('restore.processing');
            }
        };

        const clearLocal = () => {
            cancelledLocal = true;
            if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
            _cancelPendingPaint();
            try { es.close(); } catch (e) { /* ignore */ }
            if (currentRestoreEventSource === es) currentRestoreEventSource = null;
        };
        _activeSseCleanup = clearLocal;

        const finishTask = (status, opts = {}) => {
            if (taskFinished) return;
            taskFinished = true;
            clearLocal();
            _restoreSseRetryCount = 0;
            _setRestoreTaskActive(false);
            if (typeof window !== 'undefined' && window.currentTaskId === taskId) window.currentTaskId = null;
            try { localStorage.removeItem('sv_restore_session'); } catch (e) { /* ignore */ }
            if (opts.hideCard) {
                const pc = document.getElementById('progressCard');
                if (pc) SvVisibility.hide(pc);
            }
            if (window.__seedvr2Shell && typeof window.__seedvr2Shell.onTaskEnd === 'function') {
                window.__seedvr2Shell.onTaskEnd(status || 'cancelled');
            }
        };

        const scheduleReconnect = () => {
            if (taskFinished || cancelledLocal || currentRestoreEventSource !== es) return;
            try { es.close(); } catch (e) { /* ignore */ }
            currentRestoreEventSource = null;
            if (_restoreSseRetryCount >= _restoreSseMaxRetries) {
                finishTask('disconnected');
                toast(t('system.connection_failed'), 'warning', 8000);
                return;
            }
            _restoreSseRetryCount += 1;
            const retryDelay = Math.min(2000 * Math.pow(2, _restoreSseRetryCount - 1), 15000);
            retryTimer = setTimeout(() => {
                retryTimer = null;
                if (taskFinished || cancelledLocal) return;
                const pc = document.getElementById('progressCard');
                if (!pc || !SvVisibility.isVisible(pc)) {
                    finishTask('cancelled');
                    return;
                }
                startRestoreProgressSSE(taskId, taskType);
            }, retryDelay);
        };

        es.onmessage = (event) => {
            if (taskFinished || cancelledLocal || currentRestoreEventSource !== es) return;
            try {
                const data = JSON.parse(event.data);
                if (data.error) {
                    toast(data.error || t('restore.task_not_exist'), 'warning');
                    finishTask('failed', { hideCard: true });
                    return;
                }
                if (data.status === 'timeout') {
                    scheduleReconnect();
                    return;
                }
                _restoreSseRetryCount = 0;

                if (data.progress > 0) {
                    zeroProgressStart = Date.now();
                    if (data.progress !== lastProgressValue) {
                        lastProgressValue = data.progress;
                        lastProgressChangeTime = Date.now();
                        stuckWarned = false;
                    } else if (!stuckWarned && data.status === 'processing' && (Date.now() - lastProgressChangeTime) > PROGRESS_STUCK_THRESHOLD_MS) {
                        stuckWarned = true;
                        toast(t('restore.task_stuck'), 'warning', 10000);
                    }
                } else if (!stuckWarned && data.status === 'processing' && (Date.now() - zeroProgressStart) > ZERO_STUCK_THRESHOLD_MS) {
                    stuckWarned = true;
                    toast(t('restore.task_stuck'), 'warning', 10000);
                }

                const terminal = data.status === 'completed' || data.status === 'failed' || data.status === 'cancelled';
                if (terminal) {
                    _cancelPendingPaint();
                    paintProgressFrame(data);
                } else {
                    _pendingProgressData = data;
                    if (!_progressRafId) {
                        _progressRafId = requestAnimationFrame(() => {
                            _progressRafId = 0;
                            const pending = _pendingProgressData;
                            _pendingProgressData = null;
                            if (pending && !taskFinished && !cancelledLocal) paintProgressFrame(pending);
                        });
                    }
                }

                if (data.status === 'completed') {
                    if (progressText) progressText.textContent = t('restore.completed');
                    if (progressEta) progressEta.textContent = '';
                    if (progressDetail) SvVisibility.hide(progressDetail);
                    if (progressFrames) progressFrames.textContent = '';
                    if (taskStatus) {
                        taskStatus.textContent = t('status.completed');
                        taskStatus.className = 'sv-badge sv-badge-completed';
                    }
                    var _rMeta = { elapsedSec: (Date.now() - startTime) / 1000 };
                    if (data.processing_time && data.processing_time > 0) { _rMeta.processingTime = Number(data.processing_time); }
                    finishTask('completed');
                    showRestoreResult(taskId, taskType || data.task_type, _rMeta);
                    toast(`${typeLabel}: ${t('restore.completed')}`, 'success');
                    return;
                }
                if (data.status === 'failed') {
                    if (progressText) progressText.textContent = t('restore.failed');
                    if (progressDetail) SvVisibility.hide(progressDetail);
                    if (taskStatus) {
                        taskStatus.textContent = t('status.failed');
                        taskStatus.className = 'sv-badge sv-badge-failed';
                    }
                    showRestoreError(data.error || data.message || t('restore.failed'));
                    finishTask('failed');
                    return;
                }
                if (data.status === 'cancelled') {
                    if (progressText) progressText.textContent = t('restore.cancel_task');
                    if (progressDetail) SvVisibility.hide(progressDetail);
                    if (taskStatus) {
                        taskStatus.textContent = t('status.cancelled');
                        taskStatus.className = 'sv-badge sv-badge-failed';
                    }
                    finishTask('cancelled');
                }
            } catch (err) {
                console.error('SSE data parse error:', err);
                try { toast(t('restore.progress_parse_error'), 'warning', 6000); } catch (e) { /* ignore */ }
            }
        };

        es.onerror = () => {
            if (taskFinished || cancelledLocal || currentRestoreEventSource !== es) return;
            scheduleReconnect();
        };
    }

    /**
     * @function showRestoreResult
     * @description 修复完成后显示结果区域，视频显示播放器，图片显示前后对比滑块
     * @param {string} taskId - 修复任务ID
     * @param {string} taskType - 任务类型：'video' 或 'image'
     * @returns {void}
     * @private
     */
    function showRestoreResult(taskId, taskType, meta) {
        meta = meta || {};
        const progressCard = document.getElementById('progressCard');
        const resultCard = document.getElementById('resultCard');
        const resultVideo = document.getElementById('resultVideo');
        const btnDownload = document.getElementById('btnDownload');

        const errorCard = document.getElementById('errorCard');
        if (errorCard) SvVisibility.hide(errorCard);

        if (progressCard) SvVisibility.hide(progressCard);
        if (resultCard) SvVisibility.show(resultCard, 'block');
        if (btnDownload) {
            btnDownload.href = `/api/restore/${taskId}/download`;
            btnDownload.removeAttribute('disabled');
        }

        // 结果 meta 信息（耗时等）- 优先使用后端真实 processing_time 保证与终端日志一致，前端计时兜底
        const resultMetaText = document.getElementById('resultMetaText');
        if (resultMetaText) {
            let elapsedSec = null;
            if (meta.processingTime != null && isFinite(meta.processingTime)) elapsedSec = meta.processingTime;
            else if (meta.elapsedSec != null && isFinite(meta.elapsedSec)) elapsedSec = meta.elapsedSec;
            if (elapsedSec != null && isFinite(elapsedSec) && elapsedSec > 0) {
                resultMetaText.textContent = t('restore.elapsed_time', { time: formatDuration(elapsedSec) });
                SvVisibility.show(resultMetaText);
            } else {
                SvVisibility.hide(resultMetaText);
            }
        }

        // 画布工具条：结果显示后按任务类型启用对应操作组
        const canvasStateLabel = document.getElementById('canvasStateLabel');
        if (canvasStateLabel) canvasStateLabel.textContent = t('status.completed');
        const setBtn = (id, enabled) => {
            const b = document.getElementById(id);
            if (b) { enabled ? b.removeAttribute('disabled') : b.setAttribute('disabled', ''); }
        };
        setBtn('btnRestoreAgain', true);
        setBtn('btnCanvasClear', true);
        setBtn('btnCanvasReplace', true);
        const tbFileName = document.getElementById('tbFileName');
        if (tbFileName) SvVisibility.show(tbFileName);

        const compareCard = document.getElementById('compareCard');
        const plainViewer = document.getElementById('plainViewer');

        const beforeSrc = document.getElementById('imagePreview')?.src || '';

        if (taskType === 'video') {
            // B1/B19：后端已提供 /api/restore/{task_id}/input（修复前低码率代理，清理解耦），
            // 与 /download（修复后）两侧不同源 → 恢复视频前后对比，默认进入对比查看器。
            const beforeSrc = `/api/restore/${taskId}/input`;
            const afterSrc = `/api/restore/${taskId}/download`;
            const videoCompareCard = document.getElementById('videoCompareCard');
            const videoPlainViewer = document.getElementById('videoPlainViewer');

            if (compareCard) SvVisibility.hide(compareCard);
            if (plainViewer) SvVisibility.hide(plainViewer);
            if (videoPlainViewer) SvVisibility.hide(videoPlainViewer);
            if (videoCompareCard) SvVisibility.show(videoCompareCard, 'flex');
            if (resultVideo) {
                resultVideo.src = afterSrc;
                // 父层 videoPlainViewer 控制显隐，resultVideo 自身须解除 sv-hidden 以便切换对比模式后立即显示
                SvVisibility.show(resultVideo, 'block');
            }

            const vBefore = document.getElementById('videoCompareBefore');
            const vAfter = document.getElementById('videoCompareAfterImg');
            if (vBefore) vBefore.src = beforeSrc;
            if (vAfter) vAfter.src = afterSrc;

            setBtn('btnCanvasCompare', true);
            ['btnCompareHorizontal', 'btnCompareVertical', 'btnCompareZoomIn', 'btnCompareZoomOut', 'btnCompareFit', 'btnCompareReset']
                .forEach(id => setBtn(id, true));
            const cmpToggle = document.getElementById('btnCanvasCompare');
            if (cmpToggle) cmpToggle.classList.add('active');
            const vp = Core.store.loadViewPrefs();
            if (Components.compare.initVideoCompareSlider) {
                Components.compare.initVideoCompareSlider('videoCompareContainer', 'videoCompareSlider', 'videoCompareAfter');
                const activeVideo = Components.compare.getActiveVideoCompareSlider();
                if (activeVideo) {
                    if (vp.dir === 'horizontal' || vp.dir === 'vertical') activeVideo.setMode(vp.dir);
                }
            }
            if (vp.compare === false && videoCompareCard && videoPlainViewer) {
                SvVisibility.hide(videoCompareCard);
                SvVisibility.show(videoPlainViewer, 'flex');
                if (cmpToggle) cmpToggle.classList.remove('active');
            }
            return;
        }

        // 图片任务：默认进入前后对比查看器
        const afterSrc = `/api/restore/${taskId}/download`;
        if (compareCard) SvVisibility.show(compareCard, 'block');
        if (plainViewer) SvVisibility.hide(plainViewer);
        setBtn('btnCanvasCompare', true);
        setBtn('btnMagnifier', true);
        const cmpToggle = document.getElementById('btnCanvasCompare');
        if (cmpToggle) cmpToggle.classList.add('active');
        ['btnCompareHorizontal', 'btnCompareVertical', 'btnCompareZoomIn', 'btnCompareZoomOut', 'btnCompareFit', 'btnCompareReset']
            .forEach(id => setBtn(id, true));
        const compareBefore = document.getElementById('compareBefore');
        const compareAfterImg = document.getElementById('compareAfterImg');
        const plainImg = document.getElementById('plainImg');
        if (compareBefore) compareBefore.src = beforeSrc;
        if (compareAfterImg) compareAfterImg.src = afterSrc;
        if (plainImg) plainImg.src = afterSrc;
        Components.compare.initCompareSlider('compareContainer', 'compareSlider', 'compareAfter');

        // 记住查看偏好：对比方向 / 放大镜 / 对比模式
        const vp = Core.store.loadViewPrefs();
        const activeCompareSlider = Components.compare.getActiveCompareSlider();
        if (activeCompareSlider) {
            if (vp.dir === 'horizontal' || vp.dir === 'vertical') activeCompareSlider.setMode(vp.dir);
            if (vp.magnifier) {
                activeCompareSlider.setMagnifier(true);
                const mb = document.getElementById('btnMagnifier');
                if (mb) mb.classList.add('active');
            }
        }
        if (vp.compare === false && compareCard && plainViewer) {
            SvVisibility.hide(compareCard);
            SvVisibility.show(plainViewer, 'flex');
            if (cmpToggle) cmpToggle.classList.remove('active');
        }
    }

    /**
     * @function showRestoreError
     * @description 修复失败：显示错误卡片 + 重试入口，工具条回到仅保留清除/替换
     * @param {string} msg - 错误信息
     * @returns {void}
     * @private
     */
    function showRestoreError(msg) {
        const progressCard = document.getElementById('progressCard');
        const resultCard = document.getElementById('resultCard');
        const errorCard = document.getElementById('errorCard');
        const errorMsg = document.getElementById('errorMsg');
        const compareCard = document.getElementById('compareCard');
        const plainViewer = document.getElementById('plainViewer');
        const resultVideo = document.getElementById('resultVideo');

        if (progressCard) SvVisibility.hide(progressCard);
        if (resultCard) SvVisibility.show(resultCard, 'block');
        if (compareCard) SvVisibility.hide(compareCard);
        if (plainViewer) SvVisibility.hide(plainViewer);
        const videoCc = document.getElementById('videoCompareCard');
        const videoPv = document.getElementById('videoPlainViewer');
        if (videoCc) SvVisibility.hide(videoCc);
        if (videoPv) SvVisibility.hide(videoPv);
        if (resultVideo) { SvVisibility.hide(resultVideo); resultVideo.src = ''; }
        if (errorMsg) errorMsg.textContent = msg || t('restore.failed');
        if (errorCard) SvVisibility.show(errorCard, 'flex');

        const canvasStateLabel = document.getElementById('canvasStateLabel');
        if (canvasStateLabel) canvasStateLabel.textContent = t('status.failed');
        const setBtn = (id, enabled) => { const b = document.getElementById(id); if (b) { enabled ? b.removeAttribute('disabled') : b.setAttribute('disabled', ''); } };
        setBtn('btnCanvasClear', true);
        setBtn('btnCanvasReplace', true);
        setBtn('btnDownload', false);
        setBtn('btnRestoreAgain', false);
        setBtn('btnCanvasCompare', false);
        setBtn('btnMagnifier', false);
        ['btnCompareHorizontal', 'btnCompareVertical', 'btnCompareZoomIn', 'btnCompareZoomOut', 'btnCompareFit', 'btnCompareReset']
            .forEach(id => setBtn(id, false));
        const resultMetaText = document.getElementById('resultMetaText');
        if (resultMetaText) { SvVisibility.hide(resultMetaText); resultMetaText.textContent = ''; }

        // 重试：复用页面级 startRestore（由 restore.html 内联注入）
        const btnRetry = document.getElementById('btnRetry');
        if (btnRetry) {
            btnRetry.onclick = () => {
                if (typeof window.__retryRestore === 'function') {
                    if (errorCard) SvVisibility.hide(errorCard);
                    window.__retryRestore();
                }
            };
        }
    }

    /**
     * @function cancelRestoreTask
     * @description 取消正在进行的修复任务
     * @param {string} taskId - 要取消的修复任务ID
     * @returns {Promise<void>}
     */
    async function cancelRestoreTask(taskId) {
        try {
            await api.post(`/api/restore/${taskId}/cancel`, {});
            toast(t('task.canceled'), 'info');
        } catch (err) {
            toast((t('task.cancel_failed') + ': ' + err.message), 'error');
        }
    }

    // ===== 重置修复页面 =====
    /**
     * @function resetRestore
     * @description 重置修复页面状态，清除上传文件、进度条、结果显示，关闭SSE连接
     * @returns {void}
     */
    function resetRestore() {
        const progressCard = document.getElementById('progressCard');
        const resultCard = document.getElementById('resultCard');
        const compareCard = document.getElementById('compareCard');
        const batchProgressCard = document.getElementById('batchProgressCard');
        const uploadZone = document.getElementById('restoreUploadZone');
        const fileInput = document.getElementById('restoreFileInput');
        const fileInfo = document.getElementById('restoreFileInfo');
        const imagePreview = document.getElementById('imagePreview');
        const resultVideo = document.getElementById('resultVideo');
        const folderPath = document.getElementById('folderPath');
        const folderScanResults = document.getElementById('folderScanResults');

        if (progressCard) SvVisibility.hide(progressCard);
        if (resultCard) SvVisibility.hide(resultCard);
        if (compareCard) SvVisibility.hide(compareCard);
        const plainViewer = document.getElementById('plainViewer');
        if (plainViewer) SvVisibility.hide(plainViewer);
        const videoCc = document.getElementById('videoCompareCard');
        const videoPv = document.getElementById('videoPlainViewer');
        const vBefore = document.getElementById('videoCompareBefore');
        const vAfter = document.getElementById('videoCompareAfterImg');
        if (videoCc) { SvVisibility.hide(videoCc); }
        if (videoPv) { SvVisibility.hide(videoPv); }
        if (vBefore) { vBefore.removeAttribute('src'); vBefore.load && vBefore.load(); }
        if (vAfter) { vAfter.removeAttribute('src'); vAfter.load && vAfter.load(); }
        if (batchProgressCard) SvVisibility.hide(batchProgressCard);
        if (uploadZone) uploadZone.classList.remove('has-file');
        if (fileInput) fileInput.value = '';
        if (fileInfo) {
            SvVisibility.hide(fileInfo);
            fileInfo.textContent = '';
        }
        if (imagePreview) {
            SvVisibility.hide(imagePreview);
            imagePreview.src = '';
        }
        if (resultVideo) {
            SvVisibility.hide(resultVideo);
            resultVideo.src = '';
        }
        if (folderPath) folderPath.value = '';
        if (folderScanResults) folderScanResults.innerHTML = '';

        // 重置进度条（使用transform:scaleX提升性能）
        const progressBar = document.getElementById('progressBar');
        if (progressBar) {
            progressBar.style.width = '';
            progressBar.style.transform = 'scaleX(0)';
            progressBar.classList.add('animated');
            progressBar.classList.remove('bg-success');
            progressBar.classList.add('bg-primary');
            progressBar.setAttribute('aria-valuenow', '0');
        }

        // 关闭修复进度 SSE 连接与未触发的重连定时器
        closeActiveRestoreStream();
        if (window.__seedvr2Shell && typeof window.__seedvr2Shell.invoke === 'function') {
            Promise.resolve(window.__seedvr2Shell.invoke('set_window_busy', { busy: false })).catch(() => {});
        }
        // 释放并发护栏（P0-4）：重置后允许再次提交
        _setRestoreTaskActive(false);

        // 重置一体化工具条：全部操作组回到禁用态
        ['btnDownload', 'btnRestoreAgain', 'btnCanvasClear', 'btnCanvasReplace', 'btnCanvasCompare', 'btnMagnifier',
         'btnCompareHorizontal', 'btnCompareVertical', 'btnCompareZoomIn', 'btnCompareZoomOut', 'btnCompareFit', 'btnCompareReset']
            .forEach((id) => {
                const b = document.getElementById(id);
                if (b) b.setAttribute('disabled', '');
            });
        const cmpToggle = document.getElementById('btnCanvasCompare');
        if (cmpToggle) cmpToggle.classList.remove('active');
        const mgBtn = document.getElementById('btnMagnifier');
        if (mgBtn) mgBtn.classList.remove('active');
        const zoomLabel = document.getElementById('compareZoomLabel');
        if (zoomLabel) zoomLabel.textContent = '—';
        const hud = document.getElementById('compareHud');
        if (hud) hud.textContent = '—';
        const previewHud = document.getElementById('previewHud');
        if (previewHud) previewHud.textContent = '—';
        const errorCard = document.getElementById('errorCard');
        if (errorCard) SvVisibility.hide(errorCard);
        const resultMetaText = document.getElementById('resultMetaText');
        if (resultMetaText) { SvVisibility.hide(resultMetaText); resultMetaText.textContent = ''; }
        const tbFileName = document.getElementById('tbFileName');
        if (tbFileName) { SvVisibility.hide(tbFileName); tbFileName.textContent = ''; }
        // 关闭放大镜与预览查看器状态
        const activeCompareSlider = Components.compare.getActiveCompareSlider();
        if (activeCompareSlider) { try { activeCompareSlider.setMagnifier(false); } catch (e) { /* ignore */ } }
        const activePreviewViewer = Components.preview.getActivePreviewViewer();
        if (activePreviewViewer) { try { activePreviewViewer.setMagnifier(false); } catch (e) { /* ignore */ } }

        // 清除持久化的修复会话
        try { localStorage.removeItem('sv_restore_session'); } catch(e) {}
    }
    Components.progress = {
        startRestoreProgressSSE, isRestoreTaskActive, releaseRestoreTaskGuard, cancelRestoreTask,
        resetRestore, saveRestoreSession, restoreRestoreSession,
    };
})();
