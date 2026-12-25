/**
 * @file SeedVR2 - 前端交互脚本（装配入口）
 * @project SeedVR2 - AI视频/图像修复系统
 * @description E1/E2 模块化后，本文件只保留：
 *   - core/*（i18n / api / format / dom / store）与 components/*（toast / modal / license / upload /
 *     preview / compare / progress / sse / theme / locale / context-menu / dir-browser / history-actions /
 *     form / shortcuts / fonts）的装配别名；
 *   - 应用初始化 init()（系统状态浮窗、HTMX 错误联动、导航高亮与预取、移动端导航、模态框通用关闭、
 *     状态栏内存/时钟、会话保存钩子、表单与移动端折叠）；
 *   - 公开 API（window.SeedVR2，兼容 40+ 既有调用点）。
 *   各模块加载顺序见 templates/base.html 的 defer 声明：visibility → core → components → app.js。
 */

const SeedVR2 = (() => {
    'use strict';

    // ===== E1/E2 模块装配（window.SeedVR2Core / window.SeedVR2Components 由前置 defer 脚本挂载） =====
    const Core = window.SeedVR2Core;
    const Components = window.SeedVR2Components;

    const { t } = Core.i18n;
    const { api, apiErrors, csrf } = Core;
    const { httpStatusText, parseApiError } = apiErrors;
    const { getCsrfToken, csrfHeaders } = csrf;
    const { formatFileSize, formatTimestamp, formatUptime, formatDuration } = Core.format;
    const { escapeHtml, displayFileName, guardBrokenThumbs, showCard, hideCard, setButtonLoading } = Core.dom;
    const { loadUserPreferences, saveUserPreferences, loadRestorePrefs, saveRestorePrefs } = Core.store;

    const { toast } = Components.toast;
    const { confirm, confirmAsync, promptAsync, openModal, closeModal } = Components.modal;
    // 将顶层弹窗关闭统一交给 Components.modal（含 data-dismissible 与自定义钩子）。
    const { fetchLicenseState, acceptLicense } = Components.license;
    const { setupUploadZone, setupPasteUpload } = Components.upload;
    const { initGlobalSSE } = Components.sse;
    const {
        startRestoreProgressSSE, isRestoreTaskActive, releaseRestoreTaskGuard, cancelRestoreTask,
        resetRestore, saveRestoreSession, restoreRestoreSession,
    } = Components.progress;
    const { initCompareSlider, getActiveCompareSlider } = Components.compare;
    const { initPreviewViewer, destroyPreviewViewer, getActivePreviewViewer } = Components.preview;
    const { deleteHistoryRecord, clearHistoryWithOptions } = Components.historyActions;
    const { switchLocale, initLocaleDropdown } = Components.locale;
    const { showRowContextMenu, closeContextMenu, initContextMenu } = Components.contextMenu;
    const { openDirBrowser } = Components.dirBrowser;
    const { initTheme, applyTheme } = Components.theme;
    const { initFormValidation, initShrinkToggle } = Components.form;
    const { initShortcuts } = Components.shortcuts;
    const { initTaskCenter } = Components.taskCenter;

    // ===== 初始化 =====
    /**
     * @function init
     * @description 应用初始化函数，在DOM加载完成后执行，初始化所有组件和事件监听
     * @returns {void}
     */
    function init() {
        // 初始化主题
        initTheme();

        // 初始化全局SSE连接
        initGlobalSSE();

        // 初始化语言切换下拉菜单
        initLocaleDropdown();

        // 系统状态栏折叠/展开（默认收起为状态点，hover展开，点击锁定展开）
        const sysToggle = document.getElementById('sysWidgetToggle');
        const sysBody = document.getElementById('sysWidgetBody');
        const sysWidget = sysToggle ? sysToggle.closest('.sv-sys-widget') : null;
        let sysPinned = false;

        /**
         * @function setSysExpanded
         * @description 设置系统状态栏展开/折叠状态
         * @param {boolean} expanded - 是否展开
         * @param {boolean} [pin] - 是否锁定展开状态
         * @returns {void}
         */
        function setSysExpanded(expanded, pin) {
            if (!sysBody || !sysWidget) return;
            if (pin !== undefined) sysPinned = pin;
            sysBody.classList.toggle('collapsed', !expanded);
            sysWidget.classList.toggle('collapsed', !expanded);
            if (sysToggle) sysToggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
            const icon = sysToggle ? sysToggle.querySelector('i') : null;
            if (icon) icon.className = expanded ? 'bi bi-chevron-down' : 'bi bi-chevron-up';
        }

        if (sysToggle && sysBody && sysWidget) {
            // 初始化：确保默认折叠状态
            setSysExpanded(false, false);

            let sysCollapseTimer = null;

            // 点击切换锁定状态
            sysToggle.addEventListener('click', (e) => {
                e.stopPropagation();
                if (sysCollapseTimer) {
                    clearTimeout(sysCollapseTimer);
                    sysCollapseTimer = null;
                }
                const isCollapsed = sysBody.classList.contains('collapsed');
                setSysExpanded(isCollapsed, isCollapsed);
            });

            // hover自动展开（非锁定状态）
            sysWidget.addEventListener('mouseenter', () => {
                if (sysCollapseTimer) {
                    clearTimeout(sysCollapseTimer);
                    sysCollapseTimer = null;
                }
                if (!sysPinned) setSysExpanded(true, false);
            });
            sysWidget.addEventListener('mouseleave', () => {
                if (!sysPinned) {
                    // 添加延迟，防止鼠标在边缘移动时频繁闪烁
                    sysCollapseTimer = setTimeout(() => {
                        setSysExpanded(false, false);
                        sysCollapseTimer = null;
                    }, 200);
                }
            });
        }

        // HTMX全局错误联动Toast
        if (typeof htmx !== 'undefined') {
            // HTMX 若发起非安全请求，同样携带 Double-Submit CSRF 头（兜底任何未来 hx-post）
            document.body.addEventListener('htmx:configRequest', (evt) => {
                if (evt.detail && evt.detail.headers && (evt.detail.verb || 'GET').toUpperCase() !== 'GET') {
                    evt.detail.headers['X-CSRF-Token'] = getCsrfToken() || '';
                }
            });
            document.body.addEventListener('htmx:responseError', (evt) => {
                const xhr = evt.detail.xhr;
                let msg = `${t('error.request_failed')} (${xhr.status})`;
                try {
                    const data = JSON.parse(xhr.responseText);
                    msg = data.error?.message || data.detail || msg;
                } catch {}
                toast(msg, 'error');
            });

            document.body.addEventListener('htmx:sendError', (evt) => {
                const error = evt.detail.error;
                toast(`${t('error.send_failed')}: ${error?.message || t('error.network_error')}`, 'error');
            });

            // 后端通过HX-Trigger: showToast触发的事件
            document.body.addEventListener('showToast', (evt) => {
                if (evt.detail) {
                    toast(evt.detail.message, evt.detail.type || 'info');
                }
            });
        }

        // 高亮当前导航项
        const currentPath = window.location.pathname;
        document.querySelectorAll('.sv-nav-link').forEach(link => {
            const href = link.getAttribute('href');
            if (href === currentPath) {
                link.classList.add('active');
            }
        });

        // 导航预取（可选优化 C7）：hover/focus 时提前拉目标页，MPA 跳转首屏更快。
        // 只预取同源站内路径，且每个 href 仅一次；当前页与外部链接跳过。
        (function initNavPrefetch() {
            const seen = new Set();
            const prefetch = (href) => {
                if (!href || seen.has(href)) return;
                if (!href.startsWith('/') || href.startsWith('//')) return;
                if (href === window.location.pathname) return;
                seen.add(href);
                const link = document.createElement('link');
                link.rel = 'prefetch';
                link.href = href;
                link.as = 'document';
                document.head.appendChild(link);
            };
            document.querySelectorAll('.sv-nav-link[href]').forEach((a) => {
                const href = a.getAttribute('href');
                a.addEventListener('mouseenter', () => prefetch(href), { once: true, passive: true });
                a.addEventListener('focus', () => prefetch(href), { once: true });
            });
        })();

        // D8 任务中心角标与抽屉（跨页）——各子模块初始化隔离异常，单模块失败不阻断全局初始化
        try { initTaskCenter(); } catch (e) { console.error('initTaskCenter failed:', e); }

        // 移动端导航切换
        const btnToggleNav = document.getElementById('btnToggleNav');
        const mainNav = document.getElementById('mainNav');
        const mobileNavOverlay = document.getElementById('mobileNavOverlay');
        if (btnToggleNav && mainNav) {
            /**
             * @function closeMobileNav
             * @description 关闭移动端导航菜单
             * @returns {void}
             */
            function closeMobileNav() {
                mainNav.classList.remove('show');
                if (mobileNavOverlay) mobileNavOverlay.classList.remove('show');
            }

            /**
             * @function toggleMobileNav
             * @description 切换移动端导航菜单显示/隐藏
             * @returns {void}
             */
            function toggleMobileNav() {
                const isOpen = mainNav.classList.toggle('show');
                if (mobileNavOverlay) {
                    mobileNavOverlay.classList.toggle('show', isOpen);
                }
            }

            btnToggleNav.addEventListener('click', toggleMobileNav);

            if (mobileNavOverlay) {
                mobileNavOverlay.addEventListener('click', closeMobileNav);
            }

            mainNav.querySelectorAll('.sv-nav-link').forEach(link => {
                link.addEventListener('click', closeMobileNav);
            });

            document.addEventListener('keydown', (e) => {
                if (e.key === 'Escape' && mainNav.classList.contains('show')) {
                    closeMobileNav();
                }
            });
        }

        // 历史记录右键菜单交互（E2 外置到 components/context-menu.js）
        try { initContextMenu(); } catch (e) { console.error('initContextMenu failed:', e); }

        // 点击模态框外部关闭（尊重 data-dismissible="false" 与自定义 close hook）
        document.querySelectorAll('.sv-modal-overlay').forEach(overlay => {
            overlay.addEventListener('click', (e) => {
                if (e.target === overlay) {
                    closeModal(overlay.id);
                }
            });
        });

        // ESC 仅关闭视觉最顶层可关闭模态框与右键菜单（不连锁关闭多层弹窗）
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                const closed = Components.modal.closeTopModal ? Components.modal.closeTopModal() : false;
                closeContextMenu();
                return closed;
            }
        });

        // Data attribute模态框关闭按钮
        document.querySelectorAll('[data-modal-close]').forEach(btn => {
            btn.addEventListener('click', () => {
                const modalId = btn.getAttribute('data-modal-close');
                closeModal(modalId);
            });
        });

        // 键盘快捷键（F1，E2 外置到 components/shortcuts.js）
        initShortcuts();

        // 更新Widget内存进度条
        /**
         * @function updateWidgetMemory
         * @description 更新系统状态栏内存使用进度条
         * @returns {Promise<void>}
         */
        async function updateWidgetMemory() {
            try {
                const health = await api.get('/api/system/health');
                if (health.system && health.system.memory_total_gb > 0) {
                    const total = health.system.memory_total_gb;
                    const avail = health.system.memory_available_gb;
                    const usedPct = Math.round(((total - avail) / total) * 100);
                    const fillEl = document.getElementById('statusMemFill');
                    const textEl = document.getElementById('statusMemText');
                    if (fillEl) fillEl.style.transform = 'scaleX(' + (usedPct / 100) + ')';
                    if (textEl) textEl.textContent = usedPct + '%';
                }
            } catch (e) { /* ignore */ }
        }
        updateWidgetMemory();
        const _memTimer = setInterval(() => { if (!document.hidden) updateWidgetMemory(); }, 15000);
        window.addEventListener('pagehide', () => clearInterval(_memTimer), { once: true });

        // 定期更新状态栏时间（i18n格式）
        const localeMap = { zh: 'zh-CN', 'zh-TW': 'zh-TW', en: 'en-US', ja: 'ja-JP', fr: 'fr-FR' };
        const _statusTimeInterval = setInterval(() => {
            const statusTime = document.getElementById('statusTime');
            if (statusTime) {
                const currentLocale = window.__LOCALE__ || 'zh';
                statusTime.textContent = new Date().toLocaleTimeString(localeMap[currentLocale] || 'zh-CN');
            }
        }, 1000);

        window.addEventListener('beforeunload', () => {
            clearInterval(_statusTimeInterval);
        });


        // ===== 修复页面遗留会话键清理（无有效会话恢复需求，移除 pagehide/beforeunload 双写） =====
        if (typeof restoreRestoreSession === 'function') {
            restoreRestoreSession();
        }

        // 表单验证与参数联动
        try { initFormValidation(); } catch (e) { console.error('initFormValidation failed:', e); }
        try { initShrinkToggle(); } catch (e) { console.error('initShrinkToggle failed:', e); }

        // 移动端参数面板折叠
        if (window.matchMedia('(max-width: 768px)').matches) {
            document.querySelectorAll('.sv-restore-params .sv-card .sv-card-header, .sv-workflow-panel .sv-workflow-node .node-header').forEach(header => {
                header.addEventListener('click', () => {
                    const card = header.closest('.sv-card, .sv-workflow-node');
                    if (card) card.classList.toggle('expanded');
                });
            });
        }
    }

    // DOM加载完成后初始化
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    // ===== 公开 API =====
    /**
     * @namespace SeedVR2
     * @description SeedVR2前端模块公开API，供页面内联脚本和其他模块调用
     */
    return {
        /** @type {Object} HTTP API封装对象 */
        api,
        /** @type {Function} i18n翻译函数 */
        t,
        /** @type {Function} HTTP状态码文本获取 */
        httpStatusText,
        /** @type {Function} API错误解析 */
        parseApiError,
        /** @type {Function} Toast通知显示 */
        toast,
        /** @type {Function} 确认对话框（回调式，兼容既有调用点） */
        confirm,
        /** @type {Function} 确认对话框（Promise 版，替代原生 window.confirm） */
        confirmAsync,
        /** @type {Function} 输入对话框（Promise 版，替代原生 window.prompt） */
        promptAsync,
        /** @type {Function} 关闭模态框 */
        closeModal,
        /** @type {Function} 打开模态框 */
        openModal,
        /** @type {Function} 设置上传区域 */
        setupUploadZone,
        setupPasteUpload,
        /** @type {Function} 启动修复进度SSE */
        startRestoreProgressSSE,
        /** @type {Function} 是否有修复任务在进行中（并发护栏） */
        isRestoreTaskActive,
        /** @type {Function} 释放并发护栏（用户取消后调用） */
        releaseRestoreTaskGuard,
        /** @type {Function} 取消修复任务 */
        cancelRestoreTask,
        /** @type {Function} 重置修复页面 */
        resetRestore,
        /** @type {Function} 初始化对比滑块 */
        initCompareSlider,
        /** @type {Function} 初始化图片预览查看器（缩放/拖动/放大镜） */
        initPreviewViewer,
        /** @type {Function} 销毁图片预览查看器 */
        destroyPreviewViewer,
        /** @type {Function} 获取当前对比滑块实例 */
        getActiveCompareSlider,
        /** @type {Function} 获取当前预览查看器实例 */
        getActivePreviewViewer,
        /** @type {Function} 删除历史记录 */
        deleteHistoryRecord,
        /** @type {Function} 带选项清除历史记录 */
        clearHistoryWithOptions,
        /** @type {Function} 切换语言（别名） */
        cycleLocale: switchLocale,
        /** @type {Function} 切换语言 */
        switchLocale,
        /** @type {Function} 显示行右键菜单 */
        showRowContextMenu,
        /** @type {Function} 打开目录浏览器 */
        openDirBrowser,
        /** @type {Function} 显示卡片（带动画） */
        showCard,
        /** @type {Function} 隐藏卡片 */
        hideCard,
        /** @type {Function} 格式化文件大小 */
        formatFileSize,
        /** @type {Function} 格式化时间戳 */
        formatTimestamp,
        /** @type {Function} 格式化运行时间 */
        formatUptime,
        /** @type {Function} 格式化持续时间 */
        formatDuration,
        /** @type {Function} 初始化主题 */
        initTheme,
        /** @type {Function} 应用主题 */
        applyTheme,
        /** @type {Function} 把时间戳哈希文件名翻译成可读标签 */
        displayFileName,
        /** @type {Function} 缩略图降级（产物缺失时回退类型图标） */
        guardBrokenThumbs,
        /** @type {Function} HTML转义 */
        escapeHtml,
        /** @type {Function} 初始化表单验证 */
        initFormValidation,
        /** @type {Function} 获取CSRF Token */
        getCsrfToken,
        /** @type {Function} 获取CSRF请求头 */
        csrfHeaders,
        /** @type {Function} 读取许可门禁状态（横幅与协议浮层共用） */
        fetchLicenseState,
        /** @type {Function} 接受当前许可版本 */
        acceptLicense,
        /** @type {Function} 加载用户偏好 */
        loadUserPreferences,
        /** @type {Function} 保存用户偏好 */
        saveUserPreferences,
        /** @type {Function} 加载修复页表单值+解锁状态快照 */
        loadRestorePrefs,
        /** @type {Function} 增量保存修复页表单值+解锁状态 */
        saveRestorePrefs,
        /** @type {Function} 设置按钮加载状态 */
        setButtonLoading,
        /** @type {Function} 保存修复会话到 localStorage */
        saveRestoreSession,
        /** @type {Function} 从 localStorage 恢复修复会话 */
        restoreRestoreSession,
    };
})();

// 顶层 const 不会挂到 window 上：跨脚本（含桌面桥接 desktop-bridge.js）此前用
// `window.SeedVR2` 判空会永远拿到 undefined，导致桥接的 toast/白名单授权静默失效。
// 这里显式挂一份，页面内裸标识符 `SeedVR2` 与 `window.SeedVR2` 两种取法都可用。
try {
    window.SeedVR2 = SeedVR2;
} catch (e) { /* 极端环境（无 window）忽略 */ }
