/* core/i18n.js — 客户端 i18n（单源 window.__I18N__，缺键 warn 一次并返回键名）
 * E1/E2：自 app.js 原样拆出的模块（加载顺序由 templates/base.html 的 defer 顺序保证）。
 */
(function () {
    'use strict';
    const Core = window.SeedVR2Core = window.SeedVR2Core || {};
    const Components = window.SeedVR2Components = window.SeedVR2Components || {};

    // ===== 客户端 i18n =====
    /**
     * @constant {Set<string>} _missingKeys
     * @description 已告警过的缺键，避免同一个缺键在控制台刷屏
     * @private
     */
    const _missingKeys = new Set();

    /**
     * @function _lookup
     * @description 从服务端整表注入的 `window.__I18N__` 取词（唯一词源：locales/*.json）
     * @param {string} key - 翻译键名
     * @returns {string|null} 命中返回译文；未命中返回 null
     * @private
     */
    function _lookup(key) {
        const dict = window.__I18N__ || {};
        const value = dict[key];
        return typeof value === 'string' ? value : null;
    }

    /**
     * @function t
     * @description i18n 翻译函数（单源：只读 `window.__I18N__`），支持占位符替换
     * @param {string} key - 翻译键名
     * @param {Object} [params] - 占位符参数对象，键为占位符名称，值为替换内容
     * @returns {string} 翻译后的文本；缺键时 console.warn 一次并返回键名本身
     * @example
     * // 返回 "最小值为 1"
     * t('form.min_value', {min: 1});
     */
    function t(key, params) {
        let value = _lookup(key);
        if (value === null) {
            if (!_missingKeys.has(key)) {
                _missingKeys.add(key);
                console.warn('[i18n] 缺少翻译键: ' + key);
            }
            value = key;
        }
        if (params && typeof value === 'string') {
            for (const [k, v] of Object.entries(params)) {
                value = value.replace(`{${k}}`, String(v));
            }
        }
        return value;
    }
    Core.i18n = { t, lookup: _lookup };
})();
