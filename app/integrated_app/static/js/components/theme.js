/* components/theme.js — 明暗主题切换与持久化
 * E1/E2：自 app.js 原样拆出的模块（加载顺序由 templates/base.html 的 defer 顺序保证）。
 */
(function () {
    'use strict';
    const Core = window.SeedVR2Core = window.SeedVR2Core || {};
    const Components = window.SeedVR2Components = window.SeedVR2Components || {};

    // ===== 主题管理 =====
    /**
     * @function initTheme
     * @description 初始化主题切换功能，从LocalStorage读取保存的主题，默认奶油浅色主题（2026-11-17 品牌浅色化）
     * @returns {void}
     */
    function _safeStorageGet(key) {
        try { return window.localStorage ? localStorage.getItem(key) : null; } catch (e) { return null; }
    }
    function _safeStorageSet(key, val) {
        try { if (window.localStorage) localStorage.setItem(key, val); } catch (e) { /* 存储受限时仅本次会话生效 */ }
    }

    function initTheme() {
        const saved = _safeStorageGet('sv-theme-brand');
        const theme = (saved === 'dark' || saved === 'light') ? saved : 'light';
        applyTheme(theme);

        const btn = document.getElementById('btnThemeToggle');
        if (btn) {
            btn.addEventListener('click', () => {
                const current = document.documentElement.getAttribute('data-theme') || 'light';
                const next = current === 'dark' ? 'light' : 'dark';
                applyTheme(next);
                _safeStorageSet('sv-theme-brand', next);
            });
        }
    }

    /**
     * @function applyTheme
     * @description 应用指定主题，设置data-theme属性并更新主题切换按钮图标
     * @param {string} theme - 主题名称：'dark' 或 'light'
     * @returns {void}
     */
    function applyTheme(theme) {
        document.documentElement.setAttribute('data-theme', theme);
        const icon = document.getElementById('themeIcon');
        if (icon) {
            icon.className = theme === 'dark' ? 'bi bi-moon-stars-fill' : 'bi bi-sun-fill';
        }
    }
    Components.theme = { initTheme, applyTheme };
})();
