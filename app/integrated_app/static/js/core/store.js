/* core/store.js — 查看偏好 / 用户偏好 / 修复页表单偏好读写（localStorage + /api/ui/*）
 * E1/E2：自 app.js 原样拆出的模块（加载顺序由 templates/base.html 的 defer 顺序保证）。
 */
(function () {
    'use strict';
    const Core = window.SeedVR2Core = window.SeedVR2Core || {};
    const Components = window.SeedVR2Components = window.SeedVR2Components || {};
    const { api } = Core;

    /**
     * @function loadViewPrefs
     * @description 读取查看偏好（对比方向 / 放大镜 / 对比模式）
     */
    function loadViewPrefs() {
        try { return JSON.parse(localStorage.getItem('sv_view_prefs') || '{}'); } catch (e) { return {}; }
    }
    /**
     * @function saveViewPrefs
     * @description 合并保存查看偏好
     */
    function saveViewPrefs(patch) {
        try {
            const cur = loadViewPrefs();
            Object.keys(patch).forEach((k) => { cur[k] = patch[k]; });
            localStorage.setItem('sv_view_prefs', JSON.stringify(cur));
        } catch (e) { /* ignore */ }
    }

    // ===== 用户偏好持久化 =====
    /**
     * @function loadUserPreferences
     * @description 从服务器加载用户UI偏好设置
     * @returns {Promise<Object|null>} 用户偏好数据对象，加载失败返回null
     */
    async function loadUserPreferences() {
        try {
            const data = await api.get('/api/ui/preferences');
            if (data.success && data.data) {
                return data.data;
            }
        } catch (e) {
            console.debug('Load user preferences failed:', e);
        }
        return null;
    }

    /**
     * @function saveUserPreferences
     * @description 保存用户UI偏好设置到服务器
     * @param {Object} values - 要保存的偏好设置键值对
     * @returns {Promise<boolean>} 保存是否成功
     */
    async function saveUserPreferences(values) {
        try {
            const data = await api.post('/api/ui/preferences', values);
            return data.success;
        } catch (e) {
            console.error('Save user preferences failed:', e);
            return false;
        }
    }

    /**
     * @function loadRestorePrefs
     * @description 加载修复页最后一次保存的表单值 + 解锁状态快照
     * @returns {Promise<{values: Object, unlock_state: Object}|null>}
     */
    function _toRestoreSnapshot(d) {
        d = d || {};
        return {
            values: d.values || {},
            unlock_state: d.unlock_state || {},
            presets: Array.isArray(d.presets) ? d.presets : [],
            defaults: d.defaults || {},
        };
    }

    async function loadRestorePrefs() {
        try {
            const data = await api.get('/api/ui/restore-preferences');
            if (data.success && data.data) {
                return _toRestoreSnapshot(data.data);
            }
        } catch (e) {
            console.debug('Load restore preferences failed:', e);
        }
        return null;
    }

    /**
     * @function saveRestorePrefs
     * @description 增量保存修复页表单值和/或解锁状态（浅 merge，不会清空其他字段）
     * @param {Object} [payload]
     * @param {Object} [payload.values]  {form_name: value} 只传变更字段即可
     * @param {Object} [payload.unlock_state]  {form_name: true/false}
     * @returns {Promise<{values: Object, unlock_state: Object}|null>} 保存后完整快照；失败返回 null
     */
    async function saveRestorePrefs(payload) {
        try {
            const data = await api.post('/api/ui/restore-preferences', payload || {});
            if (data.success && data.data) {
                return _toRestoreSnapshot(data.data);
            }
        } catch (e) {
            console.error('Save restore preferences failed:', e);
        }
        return null;
    }
    Core.store = {
        loadViewPrefs, saveViewPrefs, loadUserPreferences, saveUserPreferences,
        loadRestorePrefs, saveRestorePrefs,
    };
})();
