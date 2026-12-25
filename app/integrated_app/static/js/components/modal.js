/* components/modal.js — 模态框 / 统一确认与输入弹窗 / 焦点陷阱（D3）
 * E1/E2：自 app.js 原样拆出的模块（加载顺序由 templates/base.html 的 defer 顺序保证）。
 */
(function () {
    'use strict';
    const Core = window.SeedVR2Core = window.SeedVR2Core || {};
    const Components = window.SeedVR2Components = window.SeedVR2Components || {};
    const { t } = Core.i18n;
    const { escapeHtml } = Core.dom;

    // 自定义关闭钩子：由模块托管的弹窗（如分步引导、带复选框的清除弹窗）
    // 经 closeModal / 全局 ESC 关闭时也必须执行完整清理并结算 Promise。
    const _closeHooks = new Map();
    function registerModalCloseHook(id, fn) {
        if (id && typeof fn === 'function') _closeHooks.set(id, fn);
    }
    function unregisterModalCloseHook(id) { _closeHooks.delete(id); }

    // ===== 确认模态框 =====
    /**
     * @function confirm
     * @description 显示确认对话框模态框
     * @param {string} title - 对话框标题
     * @param {string} message - 确认消息内容
     * @param {Function} onConfirm - 确认按钮点击回调函数
     * @returns {void}
     */
    function confirm(title, message, onConfirm) {
        const modal = document.getElementById('confirmModal');
        const titleEl = document.getElementById('confirmTitle');
        const msgEl = document.getElementById('confirmMessage');
        const actionBtn = document.getElementById('confirmAction');

        if (!modal || !titleEl || !msgEl || !actionBtn) return;

        modal._previousFocus = document.activeElement;
        titleEl.textContent = title;
        msgEl.textContent = message;

        // 终止之前的事件监听，避免重复绑定
        if (modal._confirmAbortController) {
            modal._confirmAbortController.abort();
        }
        const controller = new AbortController();
        modal._confirmAbortController = controller;

        actionBtn.addEventListener('click', () => {
            closeModal('confirmModal');
            if (typeof onConfirm === 'function') onConfirm();
        }, { signal: controller.signal });

        modal.classList.remove('hiding');
        modal.classList.add('show');
        trapFocus(modal);
    }

    /**
     * @function _openDialog
     * @description 统一确认/输入弹窗（替代原生 confirm/prompt）：class 驱动样式、
     *              焦点陷阱、ESC/点遮罩取消、返回 Promise
     * @param {Object} options - 配置
     * @param {string} options.title - 标题
     * @param {string} [options.message] - 正文（可省略）
     * @param {string} [options.inputValue] - 传入即渲染输入框（prompt 模式）
     * @param {string} [options.placeholder] - 输入框占位文案
     * @param {string} options.confirmLabel - 确认按钮文案
     * @param {string} options.cancelLabel - 取消按钮文案
     * @param {boolean} [options.danger] - 危险操作（红色确认按钮）
     * @returns {Promise<string|boolean|null>} prompt 模式返回字符串或 null；confirm 模式返回 true/false
     * @private
     */
    function _openDialog(options) {
        return new Promise((resolve) => {
            const isPrompt = options.inputValue !== undefined;
            const overlay = document.createElement('div');
            overlay.className = 'sv-modal-overlay';
            overlay.innerHTML =
                '<div class="sv-modal sv-modal-sm" role="dialog" aria-modal="true">' +
                '<div class="sv-modal-header"><h3></h3>' +
                '<button type="button" class="sv-btn sv-btn-icon sv-btn-outline" data-dialog-cancel aria-label="' +
                escapeHtml(t('common.close')) + '"><i class="bi bi-x"></i></button></div>' +
                '<div class="sv-modal-body"><p class="sv-dialog-message"></p>' +
                (isPrompt ? '<input type="text" class="sv-form-input sv-dialog-input">' : '') +
                '</div>' +
                '<div class="sv-modal-footer">' +
                '<button type="button" class="sv-btn sv-btn-secondary" data-dialog-cancel></button>' +
                '<button type="button" class="sv-btn ' + (options.danger ? 'sv-btn-danger' : 'sv-btn-primary') +
                '" data-dialog-ok></button>' +
                '</div></div>';

            const modal = overlay.firstElementChild;
            overlay.querySelector('h3').textContent = options.title || '';
            const msgEl = overlay.querySelector('.sv-dialog-message');
            if (options.message) msgEl.textContent = options.message;
            else msgEl.remove();
            const input = overlay.querySelector('.sv-dialog-input');
            if (input) {
                input.value = options.inputValue || '';
                if (options.placeholder) input.placeholder = options.placeholder;
            }
            overlay.querySelector('.sv-modal-footer [data-dialog-cancel]').textContent =
                options.cancelLabel || t('common.cancel');
            const okBtn = overlay.querySelector('[data-dialog-ok]');
            okBtn.textContent = options.confirmLabel || t('common.confirm');

            const controller = new AbortController();
            const sig = controller.signal;
            const cancelValue = isPrompt ? null : false;
            const finish = (value) => {
                controller.abort();
                unregisterModalCloseHook(overlay.id);
                releaseFocus(modal);
                overlay.classList.remove('show');
                setTimeout(() => overlay.remove(), 200);
                if (overlay._previousFocus && typeof overlay._previousFocus.focus === 'function') {
                    overlay._previousFocus.focus();
                }
                resolve(value);
            };

            overlay.addEventListener('click', (e) => { if (e.target === overlay) finish(cancelValue); }, { signal: sig });
            overlay.querySelectorAll('[data-dialog-cancel]').forEach((btn) => {
                btn.addEventListener('click', () => finish(cancelValue), { signal: sig });
            });
            okBtn.addEventListener('click', () => {
                finish(isPrompt ? String(input.value).trim() : true);
            }, { signal: sig });
            if (input) {
                input.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter') { e.preventDefault(); okBtn.click(); }
                }, { signal: sig });
            }
            overlay.id = overlay.id || ('svDynamicDialog' + Date.now() + '_' + Math.floor(Math.random() * 10000));
            registerModalCloseHook(overlay.id, () => finish(cancelValue));

            overlay._previousFocus = document.activeElement;
            document.body.appendChild(overlay);
            SvVisibility.show(overlay, 'flex');
            overlay.classList.add('show');
            trapFocus(modal);
            if (input) { input.focus(); input.select(); }
        });
    }

    /**
     * @function confirmAsync
     * @description 统一确认弹窗（替代原生 confirm），返回 Promise<boolean>
     * @param {string} title - 标题
     * @param {string} message - 正文
     * @param {Object} [options] - confirmLabel / cancelLabel / danger
     * @returns {Promise<boolean>} 确认 true，取消 false
     */
    function confirmAsync(title, message, options = {}) {
        return _openDialog({
            title,
            message,
            confirmLabel: options.confirmLabel || t('common.confirm'),
            cancelLabel: options.cancelLabel || t('common.cancel'),
            danger: !!options.danger,
        });
    }

    /**
     * @function promptAsync
     * @description 统一输入弹窗（替代原生 prompt），返回 Promise<string|null>
     * @param {string} title - 标题
     * @param {string} [value] - 输入框初始值
     * @param {Object} [options] - message / placeholder / confirmLabel / cancelLabel
     * @returns {Promise<string|null>} 确认返回去空格后的字符串，取消返回 null
     */
    function promptAsync(title, value = '', options = {}) {
        return _openDialog({
            title,
            message: options.message,
            inputValue: value,
            placeholder: options.placeholder,
            confirmLabel: options.confirmLabel || t('common.confirm'),
            cancelLabel: options.cancelLabel || t('common.cancel'),
        });
    }

    /**
     * @function trapFocus
     * @description 在模态框内设置焦点陷阱，确保Tab键不会跳出模态框（无障碍访问支持）
     * @param {HTMLElement} modalEl - 模态框元素
     * @returns {void}
     * @private
     */
    function trapFocus(modalEl) {
        const focusable = modalEl.querySelectorAll(
            'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
        );
        if (focusable.length === 0) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];

        first.focus();

        function handleTab(e) {
            if (e.key !== 'Tab') return;
            if (e.shiftKey) {
                if (document.activeElement === first) {
                    e.preventDefault();
                    last.focus();
                }
            } else {
                if (document.activeElement === last) {
                    e.preventDefault();
                    first.focus();
                }
            }
        }

        modalEl.addEventListener('keydown', handleTab);
        modalEl._focusTrapHandler = handleTab;
        modalEl._firstFocusable = first;
    }

    /**
     * @function releaseFocus
     * @description 释放模态框的焦点陷阱，移除键盘事件监听
     * @param {HTMLElement} modalEl - 模态框元素
     * @returns {void}
     * @private
     */
    function releaseFocus(modalEl) {
        if (modalEl._focusTrapHandler) {
            modalEl.removeEventListener('keydown', modalEl._focusTrapHandler);
            delete modalEl._focusTrapHandler;
        }
    }

    /**
     * @function openModal
     * @description 打开指定ID的模态框，保存之前的焦点元素，设置焦点陷阱
     * @param {string} id - 模态框元素ID
     * @returns {void}
     */
    function openModal(id) {
        const modal = document.getElementById(id);
        if (modal) {
            modal._previousFocus = document.activeElement;
            if (modal.classList.contains('sv-hidden')) SvVisibility.show(modal);
            modal.classList.remove('hiding');
            modal.classList.add('show');
            trapFocus(modal);
        }
    }

    /**
     * @function closeModal
     * @description 关闭指定ID的模态框，释放焦点陷阱，恢复焦点到之前的元素，带退出动画
     * @param {string} id - 模态框元素ID
     * @returns {void}
     */
    function closeModal(id, force) {
        const modal = document.getElementById(id);
        if (!modal) return false;
        if (!force && modal.dataset.dismissible === 'false') return false;
        if (!force && _closeHooks.has(id)) {
            _closeHooks.get(id)();
            return true;
        }
        releaseFocus(modal);
        modal.classList.add('hiding');
        modal.classList.remove('show');
        setTimeout(() => {
            modal.classList.remove('hiding');
        }, 250);
        if (modal._previousFocus && typeof modal._previousFocus.focus === 'function') {
            modal._previousFocus.focus();
            modal._previousFocus = null;
        }
        return true;
    }

    // 只关闭视觉最顶层弹窗；若最顶层为不可关闭弹窗（如首启协议门禁），ESC 不穿透到底层弹窗。
    function closeTopModal() {
        const open = Array.prototype.slice.call(document.querySelectorAll('.sv-modal-overlay.show'));
        if (!open.length) return false;
        open.sort((a, b) => {
            const za = parseInt(getComputedStyle(a).zIndex, 10) || 0;
            const zb = parseInt(getComputedStyle(b).zIndex, 10) || 0;
            return za !== zb ? za - zb : 0;
        });
        const top = open[open.length - 1];
        return closeModal(top.id);
    }
    Components.modal = {
        confirm, confirmAsync, promptAsync, openModal, closeModal, closeTopModal,
        trapFocus, releaseFocus, registerModalCloseHook, unregisterModalCloseHook,
    };
})();
