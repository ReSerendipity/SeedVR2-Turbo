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
        // === saveRestoreSession (fire-and-forget) ===
        function saveRestoreSession(overrides) {
            try {
                // 会话已被 restoreRestoreSession 清除，不再重新保存
                if (_restoreSessionCleared && !overrides.taskId) return;
                overrides = overrides || {};
                var existing = {};
                try { existing = JSON.parse(localStorage.getItem('sv_restore_session') || '{}'); } catch(e) {}
                var snap = { savedAt: Date.now() };
                // Carry forward known safe keys
                var keys = ['taskId','taskType','status','beforeSrc','fileName','fileSize',
                            'progress','progress_stage','taskStatus',
                            'batchId','batchTotal','batchCompleted','batchFailed'];
                for (var i = 0; i < keys.length; i++) {
                    if (existing[keys[i]] !== undefined) snap[keys[i]] = existing[keys[i]];
                }
                // Merge overrides
                var ovKeys = Object.keys(overrides);
                for (var j = 0; j < ovKeys.length; j++) {
                    snap[ovKeys[j]] = overrides[ovKeys[j]];
                }
                // Safely capture file info from DOM
                try {
                    var fi = document.getElementById('restoreFileInfo');
                    if (fi && SvVisibility.isVisible(fi) && !snap.fileName) {
                        var n = fi.querySelector('.sv-fileinfo-name');
                        var s = fi.querySelector('.sv-fileinfo-size');
                        if (n) snap.fileName = n.textContent || '';
                        if (s) snap.fileSize = s.textContent || '';
                    }
                } catch(e) {}
                try {
                    var bc = document.getElementById('batchProgressCard');
                    if (bc && SvVisibility.isVisible(bc)) {
                        snap.batchId = snap.batchId || existing.batchId;
                    }
                } catch(e) {}
                if (snap.fileName || snap.taskId || snap.batchId) {
                    localStorage.setItem('sv_restore_session', JSON.stringify(snap));
                }
            } catch(e) { /* Never let saveRestoreSession break the caller */ }
        }

        /**
         * @function restoreRestoreSession
     * @description On page load, check for a saved restore session and restore UI state.
     * Handles: completed (show result), processing (re-connect SSE), pending, failed.
     * @returns {Promise<void>}
     */
    async function restoreRestoreSession() {
        try {
            var saved = localStorage.getItem('sv_restore_session');
            if (!saved) return;
            var snap = JSON.parse(saved);
            // 所有含有 taskId 的会话一律清除——用户回到修复页面应看到干净的上传界面
            // 原因：服务器重启后旧任务已不活跃，SSE 也无法重连，恢复这些会话会导致空白
            if (snap.taskId) {
                localStorage.removeItem('sv_restore_session');
                _restoreSessionCleared = true;
                return;
            }
            // 无 taskId 的 uploaded 状态也清除
            localStorage.removeItem('sv_restore_session');
            _restoreSessionCleared = true;
        } catch(e) { /* ignore - best effort restore */ }
    }

    /** @var {number} _restoreSseRetryCount SSE重连计数 */
    let _restoreSseRetryCount = 0;
    /** @var {number} _restoreSseMaxRetries SSE最大重连次数 */
    const _restoreSseMaxRetries = 20;

    function startRestoreProgressSSE(taskId, taskType) {
        // 并发护栏（P0-4）：已有未终结任务时拒绝接管，避免关闭在跑任务的 SSE / 覆盖 currentTaskId。
        // 同一 taskId 的重连（超时/断线退避）必须放行，否则会切断自己的进度链路。
        if (_restoreTaskActive && _restoreActiveTaskId && _restoreActiveTaskId !== taskId) {
            toast(t('restore.task_running'), 'warning', 6000);
            return false;
        }
        _setRestoreTaskActive(true, taskId);
        // 桌面壳钩子：任务开始 → 标题切"处理中"（浏览器模式自动跳过）
        if (window.__seedvr2Shell && typeof window.__seedvr2Shell.onTaskStart === 'function') {
            window.__seedvr2Shell.onTaskStart();
        }
        // 关闭之前的连接
        if (currentRestoreEventSource) {
            currentRestoreEventSource.close();
            currentRestoreEventSource = null;
        }

        // 设置当前任务ID供取消按钮使用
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

        const es = new EventSource(`/api/restore/${taskId}/progress`);
        currentRestoreEventSource = es;

        let startTime = Date.now();
        let lastFrame = 0;
        let lastFrameTime = Date.now();
        const typeLabel = taskType === 'video' ? t('history.video') : t('history.image');

        // 标记任务是否已终结（completed/failed/cancelled），避免重连已结束的任务
        let taskFinished = false;
        // 统一终结入口：标记终结 + 释放并发护栏（页面据此恢复提交按钮）
        const finishTask = () => { taskFinished = true; _setRestoreTaskActive(false); };
        // 进度卡死检测：记录进度为0%的持续时间
        let zeroProgressStart = Date.now();
        const ZERO_STUCK_THRESHOLD_MS = 60000; // 进度为0%超过60秒视为卡死
        // 非零进度卡死检测：进度值长时间不变化也视为卡死
        let lastProgressValue = 0;
        let lastProgressChangeTime = Date.now();
        const PROGRESS_STUCK_THRESHOLD_MS = 300000; // 进度不变超过5分钟视为卡死

        // §8.12：进度 DOM 写入用 rAF 合并——SSE 突发多条消息时每帧只画最新一帧；
        // 终态（completed/failed/cancelled）取消待画帧并同步直写，保证 100% 进度条等终态字段即时落地。
        let _pendingProgressData = null;
        let _progressRafId = 0;
        const _cancelPendingPaint = () => {
            if (_progressRafId) { cancelAnimationFrame(_progressRafId); _progressRafId = 0; }
            _pendingProgressData = null;
        };
        const paintProgressFrame = (data) => {
            // 更新进度条（使用transform:scaleX提升性能，避免重排）
            if (progressBar) {
                progressBar.style.transform = `scaleX(${data.progress / 100})`;
                progressBar.setAttribute('aria-valuenow', Math.round(data.progress));
                if (data.progress >= 100) {
                    progressBar.classList.remove('animated');
                    progressBar.classList.add('bg-success');
                }
            }

            // 更新百分比文本
            if (progressPct) progressPct.textContent = `${Math.round(data.progress)}%`;
            if (progressFrames) {
                if (taskType === 'video' && data.total_frames) {
                    progressFrames.textContent = `${data.current_frame} / ${data.total_frames} 帧`;
                } else if (taskType === 'image' && data.message) {
                    progressFrames.textContent = data.message;
                } else {
                    progressFrames.textContent = '';
                }
            }

            // 基于已用时间和进度预估剩余时间
            if (progressEta) {
                if (data.progress > 2 && data.progress < 99) {
                    const elapsed = (Date.now() - startTime) / 1000;
                    const eta = (elapsed / data.progress) * (100 - data.progress);
                    if (eta > 5) {
                        progressEta.textContent = `约 ${formatDuration(eta)}`;
                    } else {
                        progressEta.textContent = '即将完成';
                    }
                } else {
                    progressEta.textContent = '';
                }
            }

            // 视频任务显示详细信息：FPS和处理阶段
            if (progressDetail && taskType === 'video' && data.current_frame) {
                SvVisibility.show(progressDetail);
                // FPS计算：统计帧间隔时间
                const now = Date.now();
                const framesDelta = (data.current_frame || 0) - lastFrame;
                const timeDelta = (now - lastFrameTime) / 1000;
                if (framesDelta > 0 && timeDelta > 0.5) {
                    const fps = (framesDelta / timeDelta).toFixed(1);
                    if (progressFps) progressFps.textContent = `${fps} fps`;
                    lastFrame = data.current_frame;
                    lastFrameTime = now;
                }
                // 根据进度判断处理阶段
                if (progressStage) {
                    const progress = data.progress || 0;
                    if (progress < 10) progressStage.textContent = t('restore.stage_encoding');
                    else if (progress < 85) progressStage.textContent = t('restore.stage_denoising');
                    else progressStage.textContent = t('restore.stage_decoding');
                }
            }

            // 图片任务：显示阶段信息（来自服务端的 message 字段）
            if (progressDetail && taskType === 'image' && data.message) {
                SvVisibility.show(progressDetail);
                if (progressStage) progressStage.textContent = data.message;
            }

            // 更新状态文本
            if (progressText) {
                const statusTexts = {
                    pending: t('status.pending'),
                    processing: `${t('restore.processing')} (${data.progress}%)`,
                };
                progressText.textContent = statusTexts[data.status] || t('restore.processing');
            }
        };

        es.onmessage = (event) => {
            try {
                const data = JSON.parse(event.data);

                // SSE error event: task doesn't exist or other server error
                if (data.error) {
                    _cancelPendingPaint();
                    console.warn('SSE error:', data.error);
                    finishTask();
                    es.close();
                    currentRestoreEventSource = null;
                    _restoreSseRetryCount = 0;
                    if (typeof window !== 'undefined') window.currentTaskId = null;
                    // 清除会话并隐藏进度卡片
                    try { localStorage.removeItem('sv_restore_session'); } catch(e) {}
                    const pc = document.getElementById('progressCard');
                    if (pc) SvVisibility.hide(pc);
                    toast(data.error || '任务不存在', 'warning');
                    return;
                }

                // SSE 超时事件：服务端在 max_duration 后发送，任务可能仍在运行
                if (data.status === 'timeout') {
                    _cancelPendingPaint();
                    es.close();
                    currentRestoreEventSource = null;
                    if (!taskFinished) {
                        _restoreSseRetryCount++;
                        if (_restoreSseRetryCount <= _restoreSseMaxRetries) {
                            console.debug('SSE timeout, auto-reconnecting (' + _restoreSseRetryCount + '/' + _restoreSseMaxRetries + ')');
                            // 指数退避重连：2s, 4s, 8s... 最大 15s
                            const retryDelay = Math.min(2000 * Math.pow(2, _restoreSseRetryCount - 1), 15000);
                            setTimeout(() => {
                                // 仅在进度卡未关闭时重连（用户可能已手动取消或离开页面）
                                const pc = document.getElementById('progressCard');
                                if (pc && SvVisibility.isVisible(pc)) {
                                    startRestoreProgressSSE(taskId, taskType);
                                }
                            }, retryDelay);
                        } else {
                            toast(t('system.connection_failed'), 'warning', 8000);
                            finishTask();
                        }
                    }
                    return;
                }

                // 重置重连计数（收到有效数据说明连接正常）
                _restoreSseRetryCount = 0;

                // 进度卡死检测：如果进度为0%超过阈值，视为任务卡死
                if (data.progress > 0) {
                    zeroProgressStart = Date.now(); // 有进度则重置计时
                    // 检测进度值是否发生变化
                    if (data.progress !== lastProgressValue) {
                        lastProgressValue = data.progress;
                        lastProgressChangeTime = Date.now();
                    } else if (data.status === 'processing' && (Date.now() - lastProgressChangeTime) > PROGRESS_STUCK_THRESHOLD_MS) {
                        // 进度值长时间不变（非零），也视为卡死
                        _cancelPendingPaint();
                        console.warn('Task appears stuck: progress unchanged at ' + data.progress + '% for ' + PROGRESS_STUCK_THRESHOLD_MS / 1000 + 's');
                        finishTask();
                        es.close();
                        currentRestoreEventSource = null;
                        if (typeof window !== 'undefined') window.currentTaskId = null;
                        try { localStorage.removeItem('sv_restore_session'); } catch(e) {}
                        const pc = document.getElementById('progressCard');
                        if (pc) SvVisibility.hide(pc);
                        toast(t('restore.task_stuck'), 'warning');
                        return;
                    }
                } else if (data.status === 'processing' && (Date.now() - zeroProgressStart) > ZERO_STUCK_THRESHOLD_MS) {
                    _cancelPendingPaint();
                    console.warn('Task appears stuck: 0% progress for ' + ZERO_STUCK_THRESHOLD_MS / 1000 + 's');
                    finishTask();
                    es.close();
                    currentRestoreEventSource = null;
                    if (typeof window !== 'undefined') window.currentTaskId = null;
                    try { localStorage.removeItem('sv_restore_session'); } catch(e) {}
                    const pc = document.getElementById('progressCard');
                    if (pc) SvVisibility.hide(pc);
                    toast(t('restore.task_stuck'), 'warning');
                    return;
                }

                // §8.12：进度条/百分比/帧/FPS/阶段等 DOM 写入合并到下一帧（同帧多条消息只画最新一条）
                if (data.status === 'completed' || data.status === 'failed' || data.status === 'cancelled') {
                    _cancelPendingPaint();
                    paintProgressFrame(data);
                } else {
                    _pendingProgressData = data;
                    if (!_progressRafId) {
                        _progressRafId = requestAnimationFrame(() => {
                            _progressRafId = 0;
                            const pending = _pendingProgressData;
                            _pendingProgressData = null;
                            if (pending) paintProgressFrame(pending);
                        });
                    }
                }

                // 会话快照写入已移除（B4）：restoreRestoreSession 为空实现（刷新即清），
                // 每条进度消息写 localStorage 属无效 I/O；进度 UI 由 SSE 实时驱动即可。

                if (data.status === 'completed') {
                    finishTask();
                    es.close();
                    currentRestoreEventSource = null;
                    _restoreSseRetryCount = 0;
                    if (typeof window !== 'undefined') window.currentTaskId = null;
                    if (progressText) progressText.textContent = t('restore.completed');
                    if (progressEta) progressEta.textContent = '';
                    if (progressDetail) SvVisibility.hide(progressDetail);
                    if (progressFrames) progressFrames.textContent = '';
                    if (taskStatus) {
                        taskStatus.textContent = t('status.completed');
                        taskStatus.className = 'sv-badge sv-badge-completed';
                    }

                    // 显示结果区域（附带耗时等元信息）
                    var _rMeta = { elapsedSec: (Date.now() - startTime) / 1000 };
                    if (data.processing_time && data.processing_time > 0) { _rMeta.processingTime = Number(data.processing_time); }
                    showRestoreResult(taskId, taskType || data.task_type, _rMeta);
                    toast(`${typeLabel}: ${t('restore.completed')}`, 'success');
                }

                // 任务失败处理
                if (data.status === 'failed') {
                    finishTask();
                    es.close();
                    currentRestoreEventSource = null;
                    _restoreSseRetryCount = 0;
                    if (typeof window !== 'undefined') window.currentTaskId = null;
                    if (progressText) progressText.textContent = t('restore.failed');
                    if (progressDetail) SvVisibility.hide(progressDetail);
                    if (taskStatus) {
                        taskStatus.textContent = t('status.failed');
                        taskStatus.className = 'sv-badge sv-badge-failed';
                    }
                    showRestoreError(data.error || data.message || t('restore.failed'));
                    return;
                }

                // 任务取消处理
                if (data.status === 'cancelled') {
                    finishTask();
                    es.close();
                    currentRestoreEventSource = null;
                    _restoreSseRetryCount = 0;
                    if (typeof window !== 'undefined') window.currentTaskId = null;
                    if (progressText) progressText.textContent = t('restore.cancel_task');
                    if (progressDetail) SvVisibility.hide(progressDetail);
                    if (taskStatus) {
                        taskStatus.textContent = t('status.cancelled');
                        taskStatus.className = 'sv-badge sv-badge-failed';
                    }
                }

                // 桌面壳钩子：任务终结 → 恢复空闲标题 + 系统通知（浏览器模式自动跳过）
                if (taskFinished && window.__seedvr2Shell && typeof window.__seedvr2Shell.onTaskEnd === 'function') {
                    window.__seedvr2Shell.onTaskEnd(data.status);
                }
            } catch (err) {
                // 单条 SSE 消息处理失败不得让进度链路静默假死：记录 + 告警 + 保持连接继续接收
                console.error('SSE data parse error:', err);
                try {
                    toast(
                        t('restore.progress_parse_error'),
                        'warning',
                        6000
                    );
                } catch (e) { /* 告警本身失败不得影响连接 */ }
            }
        };

        es.onerror = () => {
            _cancelPendingPaint();
            es.close();
            currentRestoreEventSource = null;
            // 连接断开时自动重连（只要任务未终结）
            if (!taskFinished) {
                _restoreSseRetryCount++;
                // 连续失败3次以上，可能是任务不存在，清除会话
                if (_restoreSseRetryCount > 3) {
                    console.warn('SSE connection failed ' + _restoreSseRetryCount + ' times, task may not exist');
                    finishTask();
                    _restoreSseRetryCount = 0;
                    if (typeof window !== 'undefined') window.currentTaskId = null;
                    try { localStorage.removeItem('sv_restore_session'); } catch(e) {}
                    const pc = document.getElementById('progressCard');
                    if (pc) SvVisibility.hide(pc);
                    toast(t('restore.task_not_found'), 'warning');
                    return;
                }
                if (_restoreSseRetryCount <= _restoreSseMaxRetries) {
                    console.debug('SSE connection lost, auto-reconnecting (' + _restoreSseRetryCount + '/' + _restoreSseMaxRetries + ')');
                    const retryDelay = Math.min(2000 * Math.pow(2, _restoreSseRetryCount - 1), 15000);
                    setTimeout(() => {
                        const pc = document.getElementById('progressCard');
                        if (pc && SvVisibility.isVisible(pc)) {
                            startRestoreProgressSSE(taskId, taskType);
                        }
                    }, retryDelay);
                } else {
                    toast(t('system.connection_failed'), 'warning', 8000);
                    finishTask();
                }
            }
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
                resultMetaText.textContent = `耗时 ${formatDuration(elapsedSec)}`;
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

        // 持久化结果状态到 sessionStorage，切页返回时可恢复
        const beforeSrc = document.getElementById('imagePreview')?.src || '';
        try {
            sessionStorage.setItem('sv_restore_result', JSON.stringify({
                taskId, taskType, beforeSrc
            }));
        } catch (e) { /* ignore quota errors */ }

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
            progressBar.style.transform = 'scaleX(0)';
            progressBar.classList.add('animated');
            progressBar.classList.remove('bg-success');
            progressBar.classList.add('bg-primary');
            progressBar.setAttribute('aria-valuenow', '0');
        }

        // 关闭修复进度SSE连接
        if (currentRestoreEventSource) {
            currentRestoreEventSource.close();
            currentRestoreEventSource = null;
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
