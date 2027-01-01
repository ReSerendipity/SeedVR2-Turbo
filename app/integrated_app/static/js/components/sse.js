/* components/sse.js — 全局 SSE 连接（指数退避重连 / 心跳 / model_status / progress / system_notice）
 * E1/E2：自 app.js 原样拆出的模块（加载顺序由 templates/base.html 的 defer 顺序保证）。
 */
(function () {
    'use strict';
    const Core = window.SeedVR2Core = window.SeedVR2Core || {};
    const Components = window.SeedVR2Components = window.SeedVR2Components || {};
    const { t } = Core.i18n;
    const { toast } = Components.toast;

    // ===== 全局 SSE 连接 =====
    /**
     * @var {EventSource|null} globalEventSource
     * @description 全局SSE连接实例，用于接收服务器推送的系统状态事件
     * @private
     */
    let globalEventSource = null;
    /**
     * @var {number} _sseRetryCount
     * @description SSE连接重试计数器
     * @private
     */
    let _sseRetryCount = 0;
    /**
     * @var {number|null} _sseRetryTimer
     * @description SSE重设定时器ID
     * @private
     */
    let _sseRetryTimer = null;
    let _lastReconnectToastAt = 0;

    // 卸载清理只注册一次（不随每次重连累积监听器）
    if (typeof window !== 'undefined' && !window.__svGlobalSseUnloadBound) {
        window.__svGlobalSseUnloadBound = true;
        window.addEventListener('beforeunload', () => {
            if (_sseRetryTimer) { clearTimeout(_sseRetryTimer); _sseRetryTimer = null; }
            if (globalEventSource) {
                try { globalEventSource.close(); } catch (e) { /* ignore */ }
                globalEventSource = null;
                window.__sseConnection = null;
            }
        });
    }
    /**
     * @constant {number} SSE_MAX_RETRIES
     * @description SSE连接最大重试次数，超过后停止重连并通知用户
     * @default 10
     */
    const SSE_MAX_RETRIES = 10;

    /**
     * @function _updateSSEStatusUI
     * @description 更新SSE连接状态UI指示器（状态栏小圆点）
     * @param {string} state - 连接状态：online/reconnecting/offline
     * @returns {void}
     * @private
     */
    function _updateSSEStatusUI(state) {
        const dot = document.getElementById('statusDot');
        if (!dot) return;
        dot.classList.remove('online', 'reconnecting', 'offline');
        if (state === 'online') {
            dot.classList.add('online');
            dot.title = '';
        } else if (state === 'reconnecting') {
            dot.classList.add('reconnecting');
            dot.title = t('system.connection_failed');
        } else {
            dot.classList.add('offline');
            dot.title = t('system.connection_failed');
        }
    }

    /**
     * @function updateStatusFromEvent
     * @description 从 SSE 事件数据更新系统状态栏（GPU 状态、模型加载状态）
     * @param {Object} data - SSE 事件数据对象
     * @param {boolean} [data.gpu_available] - GPU是否可用
     * @param {string} [data.gpu_name] - GPU名称
     * @param {boolean} [data.model_loaded] - 模型是否已加载（model_registry.get_status 字段）
     * @param {boolean} [data.load_in_progress] - 是否正在加载（同上）
     * @param {string} [data.current_model_size] - 当前模型规格（3b / 7b …）
     * @param {string} [data.current_precision] - 当前精度（fp16 / fp8 …）
     * @returns {void}
     */
    function updateStatusFromEvent(data) {
        const statusModel = document.getElementById('statusModel');
        const statusGpu = document.getElementById('statusGpu');
        if (!statusModel || !statusGpu) return;

        // 更新GPU状态显示
        if (data.gpu_available !== undefined) {
            if (data.gpu_available) {
                statusGpu.textContent = t('status.gpu_detected', { name: data.gpu_name || 'NVIDIA' });
                statusGpu.classList.remove('is-warning');
            } else {
                statusGpu.textContent = t('status.gpu_not_found');
                statusGpu.classList.add('is-warning');
            }
        }

        // 更新模型加载状态显示。
        // 载荷形状以 model_registry.get_status() 为准（经 lifecycle_shutdown 桥接发布）：
        // { model_loaded, load_in_progress, current_model_size, current_precision, model_info }。
        // 旧实现判 data.status === 'loaded'，与该形状不匹配 → 状态浮窗恒为「初始化中」。
        if (typeof data.load_in_progress === 'boolean' || typeof data.model_loaded === 'boolean') {
            if (data.load_in_progress) {
                statusModel.textContent = t('status.model_loading');
                statusModel.classList.add('is-busy');
                statusModel.classList.remove('is-warning');
            } else if (data.model_loaded) {
                const name = [data.current_model_size, data.current_precision].filter(Boolean).join(' · ');
                statusModel.textContent = name ? t('status.model_loaded', { name }) : t('status.model_loaded');
                statusModel.classList.remove('is-busy', 'is-warning');
            } else {
                statusModel.textContent = t('status.model_unloaded');
                statusModel.classList.remove('is-busy', 'is-warning');
            }
        }
    }

    /**
     * @function initGlobalSSE
     * @description 初始化全局SSE连接，支持自动重连（指数退避策略），监听心跳、进度、模型状态等事件
     * @returns {void}
     */
    function initGlobalSSE() {
        // 测试可注入开关：仅当显式置为 true 时跳过连接。生产路径从不设置这个全局量，
        // 因此默认行为与加这一段之前逐字一致（含首次连接与 onerror 里的退避重连——
        // 重连也是走本函数，所以一处 guard 就够）。
        // E2E 用它断开 EventSource 与 waitForLoadState('networkidle') 的耦合，
        // 见 tests/fixtures/api-mocks.ts 的 setupAllMocks(page, { sse })。
        if (window.__svDisableSSE === true) {
            return;
        }
        // 关闭现有连接（仅本实例回调可清空全局引用）
        if (globalEventSource) {
            try { globalEventSource.close(); } catch (e) { /* ignore */ }
            globalEventSource = null;
        }
        if (_sseRetryTimer) {
            clearTimeout(_sseRetryTimer);
            _sseRetryTimer = null;
        }

        // 超过最大重试次数，停止重连
        if (_sseRetryCount >= SSE_MAX_RETRIES) {
            console.error('SSE max retries reached, stopping reconnection');
            _updateSSEStatusUI('offline');
            toast(t('system.connection_failed'), 'error', 8000);
            return;
        }

        globalEventSource = new EventSource('/api/sse/events');
        window.__sseConnection = globalEventSource;

        // 心跳事件处理（保持连接活跃）
        globalEventSource.addEventListener('heartbeat', (event) => {
            try {
                const data = JSON.parse(event.data);
                // 静默处理心跳，不打印日志
            } catch (err) {
                console.debug('SSE heartbeat parse error:', err);
            }
        });

        // 进度事件处理（由具体页面订阅处理，此处仅监听通道）
        globalEventSource.addEventListener('progress', (event) => {
            try {
                const data = JSON.parse(event.data);
                // D5：全局进度事件转发为 DOM 事件，供历史页等按需节流刷新（页面未监听则无副作用）
                try {
                    document.dispatchEvent(new CustomEvent('sv:task-progress', { detail: data }));
                } catch (e) { /* 事件广播失败不影响连接 */ }
            } catch (err) {
                console.debug('SSE progress parse error:', err);
            }
        });

        // 模型状态事件处理
        globalEventSource.addEventListener('model_status', (event) => {
            try {
                const data = JSON.parse(event.data);
                // 更新系统状态栏
                updateStatusFromEvent(data);
            } catch (err) {
                console.debug('SSE model_status parse error:', err);
            }
        });

        // 系统通知事件（成本治理 P1-1：磁盘水位触发的输出清理等全局告警）
        globalEventSource.addEventListener('system_notice', (event) => {
            try {
                const data = JSON.parse(event.data);
                const level = data.level === 'warning' ? 'warning' : 'info';
                toast(data.message || t('system.notice'), level, 10000);
            } catch (err) {
                console.debug('SSE system_notice parse error:', err);
            }
        });

        const es = globalEventSource;
        let openedAt = 0;
        let stableTimer = null;

        // 只有连接稳定存活 ≥15s 才清零重试计数，避免 200 后立即断开导致 1s 无限重连风暴
        es.onopen = () => {
            if (globalEventSource !== es) return;
            openedAt = Date.now();
            _updateSSEStatusUI('online');
            if (stableTimer) clearTimeout(stableTimer);
            stableTimer = setTimeout(() => {
                if (globalEventSource !== es) return;
                if (_sseRetryCount > 0) {
                    const now = Date.now();
                    if (now - _lastReconnectToastAt > 30000) {
                        _lastReconnectToastAt = now;
                        toast(t('system.reconnected'), 'success', 2000);
                    }
                }
                _sseRetryCount = 0;
            }, 15000);
            if (openedAt) { /* keep reference */ }
        };

        // 连接错误时使用指数退避策略重连（身份守卫：旧实例 onerror 不得关闭新连接）
        es.onerror = () => {
            if (globalEventSource !== es) return;
            if (stableTimer) { clearTimeout(stableTimer); stableTimer = null; }
            try { es.close(); } catch (e) { /* ignore */ }
            globalEventSource = null;
            window.__sseConnection = null;
            _sseRetryCount++;
            _updateSSEStatusUI('reconnecting');
            const delay = Math.min(1000 * Math.pow(2, _sseRetryCount - 1), 30000);
            if (_sseRetryTimer) clearTimeout(_sseRetryTimer);
            _sseRetryTimer = setTimeout(() => {
                _sseRetryTimer = null;
                initGlobalSSE();
            }, delay);
        };
    }
    Components.sse = { initGlobalSSE, updateStatusFromEvent };
})();
