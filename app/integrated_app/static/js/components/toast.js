/* components/toast.js — Toast 通知 + 错误可行动化映射（D4）
 * E1/E2：自 app.js 原样拆出的模块（加载顺序由 templates/base.html 的 defer 顺序保证）。
 */
(function () {
    'use strict';
    const Core = window.SeedVR2Core = window.SeedVR2Core || {};
    const Components = window.SeedVR2Components = window.SeedVR2Components || {};
    const { t } = Core.i18n;
    const { escapeHtml, clickIfPresent, dispatchOrNavigate } = Core.dom;

    // ===== Toast 通知 =====
    /**
     * @constant {number} MAX_TOASTS
     * @description 屏幕上同时显示的最大Toast通知数量，超过此数量时最早的Toast会自动关闭
     * @default 3
     */
    const MAX_TOASTS = 3;

    /**
     * @constant {Array<{labelKey: string, test: RegExp, run: Function}>} ERROR_ACTIONS
     * @description 错误 → 「下一步」动作映射（顺序敏感：越具体的越靠前）
     */
    const ERROR_ACTIONS = [
        {
            // 模型未加载（503）：给出「前往下载管理」，而不是让用户猜去哪里装权重
            labelKey: 'error.action_open_downloads',
            test: /模型未加载|模型尚未加载|model not loaded|model is not loaded|请先加载模型/i,
            run: () => { window.location.assign('/downloads'); },
        },
        {
            // 显存不足：给出「应用推荐参数」，而不是让用户自己找侧栏
            labelKey: 'error.action_apply_recommend',
            test: /显存不足|显存不够|out of memory|cuda out of memory|\boom\b|memoryerror/i,
            run: () => {
                if (clickIfPresent('btnApplyRecommend')) return;
                dispatchOrNavigate('sv:apply-recommend', '/restore');
            },
        },
        {
            // 目录/权限类 403：给出「管理允许目录」
            labelKey: 'error.action_manage_allowlist',
            test: /403|forbidden|白名单|允许目录|不在允许|无权限|越权|pathguard/i,
            run: () => {
                if (clickIfPresent('btnAllowDirAdd')) return;
                dispatchOrNavigate('sv:switch-batch', '/restore');
            },
        },
        {
            // 文件过大：引导到批量模式（按路径处理，不必整文件上传）
            labelKey: 'error.action_use_batch',
            test: /超过限制|文件大小|too large|payload too large|exceeds/i,
            run: () => dispatchOrNavigate('sv:switch-batch', '/restore'),
        },
    ];

    /**
     * @function resolveErrorAction
     * @description 把错误文案解析成「下一步」动作；无法归类时降级为「重试」
     * @param {string} message - 错误消息原文
     * @returns {{labelKey: string, run: Function}} 动作描述
     * @private
     */
    function resolveErrorAction(message) {
        const text = String(message || '');
        for (const action of ERROR_ACTIONS) {
            if (action.test.test(text)) {
                return { labelKey: action.labelKey, run: action.run };
            }
        }
        return {
            labelKey: 'error.action_retry',
            run: () => {
                if (!clickIfPresent('btnRefresh')) window.location.reload();
            },
        };
    }

    /**
     * @function toast
     * @description 显示Toast通知消息，支持多种类型、自动关闭、错误详情展开和重试操作
     * @param {string} message - 通知消息内容
     * @param {string} [type='info'] - 通知类型：success/error/warning/info
     * @param {number} [duration=4000] - 自动关闭延迟时间（毫秒）
     * @returns {void}
     */
    function toast(message, type = 'info', duration = 4000) {
        const container = document.getElementById('toastContainer');
        if (!container) return;
        // 非字符串输入统一转为字符串，防止 message.length / substring 抛 TypeError
        message = (message === null || message === undefined) ? '' : String(message);
        const escHtml = (s) => Core.dom.escapeHtml(String(s));

        // 限制最大数量，超出时移除最早的通知
        if (container.children.length >= MAX_TOASTS) {
            const oldest = container.firstElementChild;
            if (oldest) oldest.remove();
        }

        const iconMap = {
            success: 'bi-check-circle-fill',
            error: 'bi-exclamation-circle-fill',
            warning: 'bi-exclamation-triangle-fill',
            info: 'bi-info-circle-fill',
        };

        const el = document.createElement('div');
        el.className = `sv-toast toast-${type}`;

        const iconEl = document.createElement('i');
        iconEl.className = `bi ${iconMap[type] || iconMap.info}`;

        const msgSpan = document.createElement('span');
        msgSpan.style.flex = '1';
        // 长错误消息采用概要+可展开详情的双层展示
        if (type === 'error' && message.length > 60) {
            const briefEnd = message.indexOf(':');
            if (briefEnd > 0 && briefEnd < 40) {
                const brief = message.substring(0, briefEnd);
                const detail = message.substring(briefEnd + 1).trim();
                msgSpan.innerHTML = `<span class="sv-toast-brief">${escHtml(brief)}</span><details class="sv-toast-details"><summary>${escHtml(t('common.view_details'))}</summary><div class="sv-toast-detail-wrap"><span class="sv-toast-detail-text">${escHtml(detail)}</span><button type="button" class="sv-toast-copy" title="${escHtml(t('common.copy'))}"><i class="bi bi-clipboard"></i></button></div></details>`;
                // 添加复制功能
                const copyBtn = msgSpan.querySelector('.sv-toast-copy');
                if (copyBtn) {
                    copyBtn.addEventListener('click', (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        try {
                            navigator.clipboard.writeText(detail).then(() => {
                                copyBtn.innerHTML = '<i class="bi bi-check-lg"></i>';
                                setTimeout(() => { copyBtn.innerHTML = '<i class="bi bi-clipboard"></i>'; }, 2000);
                            }).catch((err) => console.warn('clipboard write failed:', err));
                        } catch (err) {
                            console.warn('clipboard write failed:', err);
                        }
                    });
                }
            } else {
                msgSpan.innerHTML = `<span class="sv-toast-brief">${escapeHtml(message)}</span><button type="button" class="sv-toast-copy sv-toast-copy-inline" title="${escapeHtml(t('common.copy'))}"><i class="bi bi-clipboard"></i></button>`;
                const copyBtn = msgSpan.querySelector('.sv-toast-copy');
                if (copyBtn) {
                    copyBtn.addEventListener('click', (e) => {
                        e.preventDefault();
                        e.stopPropagation();
                        try {
                            navigator.clipboard.writeText(message).then(() => {
                                copyBtn.innerHTML = '<i class="bi bi-check-lg"></i>';
                                setTimeout(() => { copyBtn.innerHTML = '<i class="bi bi-clipboard"></i>'; }, 2000);
                            }).catch((err) => console.warn('clipboard write failed:', err));
                        } catch (err) {
                            console.warn('clipboard write failed:', err);
                        }
                    });
                }
            }
        } else {
            msgSpan.textContent = message;
        }

        // 错误可行动化（D4）：按错误类型给出「下一步」按钮，而不是一律「重试」。
        // 旧实现里 actionMap 只存了状态码文案、且从未被读取（死代码），按钮恒为「重试」。
        if (type === 'error') {
            const action = resolveErrorAction(message);
            const actionBtn = document.createElement('button');
            actionBtn.className = 'sv-toast-action';
            actionBtn.textContent = t(action.labelKey);
            actionBtn.addEventListener('click', () => {
                el.classList.add('toast-out');
                setTimeout(() => el.remove(), 300);
                action.run();
            });
            msgSpan.appendChild(actionBtn);
        }

        const closeBtn = document.createElement('button');
        closeBtn.className = 'sv-toast-close';
        closeBtn.setAttribute('aria-label', t('common.close'));
        closeBtn.addEventListener('click', () => {
            el.classList.add('toast-out');
            setTimeout(() => el.remove(), 300);
        });

        const closeIcon = document.createElement('i');
        closeIcon.className = 'bi bi-x';
        closeBtn.appendChild(closeIcon);

        el.appendChild(iconEl);
        el.appendChild(msgSpan);
        el.appendChild(closeBtn);

        container.appendChild(el);

        // 自动关闭定时器：悬停/聚焦时暂停计时，移开后重新计时（避免阅读详情时点不到按钮）
        let remaining = Math.max(1500, Number(duration) || 4000);
        let startedAt = Date.now();
        let autoTimer = null;
        const dismiss = () => {
            if (autoTimer) { clearTimeout(autoTimer); autoTimer = null; }
            if (!el.isConnected) return;
            el.classList.add('toast-out');
            setTimeout(() => el.remove(), 300);
        };
        const schedule = () => {
            if (!el.isConnected) return;
            startedAt = Date.now();
            autoTimer = setTimeout(dismiss, remaining);
        };
        el.addEventListener('mouseenter', () => {
            if (autoTimer) { clearTimeout(autoTimer); autoTimer = null; remaining = Math.max(1000, remaining - (Date.now() - startedAt)); }
        });
        el.addEventListener('mouseleave', schedule);
        el.addEventListener('focusin', () => {
            if (autoTimer) { clearTimeout(autoTimer); autoTimer = null; }
        });
        el.addEventListener('focusout', schedule);
        schedule();
    }
    Components.toast = { toast, resolveErrorAction };
})();
