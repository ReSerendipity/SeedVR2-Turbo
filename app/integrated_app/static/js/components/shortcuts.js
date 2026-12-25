/* components/shortcuts.js — 全局快捷键（Alt+1..6 导航 / Ctrl+Enter 提交 / ? 帮助浮层，F1）
 * E1/E2：自 app.js 原样拆出的模块（加载顺序由 templates/base.html 的 defer 顺序保证）。
 */
(function () {
    'use strict';
    const Core = window.SeedVR2Core = window.SeedVR2Core || {};
    const Components = window.SeedVR2Components = window.SeedVR2Components || {};
    const { t } = Core.i18n;
    const { escapeHtml } = Core.dom;
    const { trapFocus, releaseFocus } = Components.modal;

    function initShortcuts() {
            // 键盘快捷键：Alt+数字直达导航
            // 不使用Ctrl+数字（浏览器标签页切换冲突）
            // Alt+数字在键盘上横向连续，手部移动距离最短
            // 注意：Windows下Alt键会激活菜单栏，需在keydown阶段阻止默认行为
            /**
             * @constant {Object} NAV_SHORTCUTS
             * @description 导航快捷键映射，Alt+数字键对应不同页面
             */
            const NAV_SHORTCUTS = {
                '1': { path: '/', labelKey: 'nav.home' },
                '2': { path: '/restore', labelKey: 'nav.restore' },
                '3': { path: '/history', labelKey: 'nav.history' },
                '4': { path: '/settings', labelKey: 'nav.settings' },
                '5': { path: '/downloads', labelKey: 'nav.downloads' },
                '6': { path: '/system-status', labelKey: 'nav.system' },
            };

            /**
             * @function isInputFocused
             * @description 检查当前焦点是否在输入元素上（避免快捷键与输入冲突）
             * @returns {boolean} 是否在输入元素上
             */
            function isInputFocused() {
                const el = document.activeElement;
                if (!el) return false;
                const tag = el.tagName;
                return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
            }

            // 在keydown阶段（捕获阶段）阻止Alt键激活菜单栏，并处理快捷键
            document.addEventListener('keydown', (e) => {
                if (!e.altKey || e.ctrlKey || e.shiftKey || e.metaKey) return;
                if (isInputFocused()) return;

                const key = e.key.toLowerCase();
                const shortcut = NAV_SHORTCUTS[key];
                if (shortcut) {
                    e.preventDefault();
                    e.stopPropagation();
                    window.location.href = shortcut.path;
                }
            }, true); // 使用捕获阶段，优先于浏览器默认处理

            /**
             * @function openShortcutHelp
             * @description 快捷键帮助浮层（F1）：`?` 开关，列出全部全局快捷键；
             *              与对比查看器内的按键（方向键/±/F/0/H/V/空格）同一份口径。
             * @returns {void}
             */
            function openShortcutHelp() {
                const existing = document.getElementById('svShortcutHelp');
                if (existing) {
                    releaseFocus(existing.querySelector('.sv-modal'));
                    existing.remove();
                    return;
                }
                const rows = [
                    ['Alt + 1 … 6', t('help.nav')],
                    ['Ctrl + Enter', t('help.submit')],
                    ['Esc', t('help.escape')],
                    ['← ↑ → ↓ · + − · F · 0 · H V', t('help.viewer')],
                    ['Space', t('help.play')],
                    ['?', t('help.help')],
                ];
                const overlay = document.createElement('div');
                overlay.className = 'sv-modal-overlay show';
                overlay.id = 'svShortcutHelp';
                overlay.innerHTML =
                    '<div class="sv-modal sv-modal-sm" role="dialog" aria-modal="true">' +
                    '<div class="sv-modal-header"><h3>' + escapeHtml(t('help.title')) + '</h3>' +
                    '<button type="button" class="sv-btn sv-btn-icon sv-btn-outline" data-shortcut-close aria-label="' +
                    escapeHtml(t('common.close')) + '"><i class="bi bi-x"></i></button></div>' +
                    '<div class="sv-modal-body"><dl class="sv-shortcut-list">' +
                    rows.map(([keys, label]) =>
                        '<div class="sv-shortcut-row"><dt><kbd>' + escapeHtml(keys) + '</kbd></dt><dd>' +
                        escapeHtml(label) + '</dd></div>'
                    ).join('') +
                    '</dl>' +
                    (typeof window.SeedVR2Onboarding === 'object' && window.SeedVR2Onboarding
                        ? '<div class="sv-shortcut-onb"><button type="button" class="sv-btn sv-btn-outline sv-btn-sm" data-restart-onboarding>' +
                          escapeHtml(t('restore.onboarding_restart')) + '</button></div>'
                        : '') +
                    '</div></div>';
                document.body.appendChild(overlay);
                const modal = overlay.querySelector('.sv-modal');
                trapFocus(modal);
                const controller = new AbortController();
                const close = () => {
                    controller.abort();
                    releaseFocus(modal);
                    overlay.remove();
                };
                overlay.querySelectorAll('[data-shortcut-close]').forEach((btn) => {
                    btn.addEventListener('click', close, { signal: controller.signal });
                });
                overlay.querySelectorAll('[data-restart-onboarding]').forEach((btn) => {
                    btn.addEventListener('click', () => {
                        close();
                        if (window.SeedVR2Onboarding) window.SeedVR2Onboarding.start();
                    }, { signal: controller.signal });
                });
                overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); }, { signal: controller.signal });
                document.addEventListener('keydown', (e) => {
                    if (e.key === 'Escape') { e.preventDefault(); close(); }
                }, { signal: controller.signal });
            }

            // 全局快捷键（F1）：Ctrl/Cmd+Enter 提交当前修复任务，`?` 打开帮助浮层。
            // 与 Alt+数字导航分开注册：本组允许组合键且需要跳过输入框。
            document.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                    const submit = document.getElementById('btnStartRestore');
                    if (submit && !submit.hasAttribute('disabled')) {
                        e.preventDefault();
                        submit.click();
                    }
                    return;
                }
                if (e.key === '?' && !e.ctrlKey && !e.metaKey && !e.altKey && !isInputFocused()) {
                    e.preventDefault();
                    openShortcutHelp();
                }
            });
    }
    Components.shortcuts = { initShortcuts };
})();
