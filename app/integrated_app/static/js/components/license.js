/* components/license.js — 许可门禁状态读取与接受（单一实现）
 * E1/E2：自 app.js 原样拆出的模块（加载顺序由 templates/base.html 的 defer 顺序保证）。
 */
(function () {
    'use strict';
    const Core = window.SeedVR2Core = window.SeedVR2Core || {};
    const Components = window.SeedVR2Components = window.SeedVR2Components || {};
    const { csrfHeaders } = Core.csrf;

    // ===== 许可确认门禁（单一实现） =====
    /**
     * @constant {string} LICENSE_CACHE_KEY
     * @description localStorage 中缓存「已接受版本」的键；值形如 `<license_version>/<eula_version>`
     */
    const LICENSE_CACHE_KEY = 'sv_license_accepted';

    /**
     * @function fetchLicenseState
     * @description 读取许可门禁状态：版本源取服务端，localStorage 只做「已接受版本」缓存。
     *              base.html 许可横幅与 /restore 协议浮层共用本函数，避免两套口径。
     * @returns {Promise<{version: string, accepted: string|null, needShow: boolean, needsAcceptance: boolean}|null>}
     */
    async function fetchLicenseState() {
        try {
            const r = await fetch('/api/license/status');
            if (!r.ok) return null;
            const s = await r.json();
            if (!s || !s.available || !s.product) return null;
            const version = `${s.product.license_version}/${s.product.eula_version}`;
            let accepted = null;
            try { accepted = localStorage.getItem(LICENSE_CACHE_KEY); } catch (e) { /* 读缓存失败按未接受处理 */ }
            const serverNeeds = typeof s.needs_acceptance === 'boolean' ? s.needs_acceptance : null;
            return {
                version,
                accepted,
                needShow: serverNeeds !== null ? serverNeeds : (accepted !== version),
                needsAcceptance: !!s.needs_acceptance,
            };
        } catch (e) {
            return null; // 许可接口不可用时不阻断主流程
        }
    }

    /**
     * @function acceptLicense
     * @description 接受当前许可版本：POST /api/license/accept（带 CSRF 头）并写本地已接受版本缓存
     * @returns {Promise<string|null>} 已接受的版本串；失败抛错
     */
    async function acceptLicense() {
        const st = await fetchLicenseState();
        const headers = Object.assign({ 'Content-Type': 'application/json' }, csrfHeaders());
        const r = await fetch('/api/license/accept', { method: 'POST', headers, body: '{}' });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        if (st && st.version) {
            try { localStorage.setItem(LICENSE_CACHE_KEY, st.version); } catch (e) { /* 缓存失败不影响服务端记录 */ }
            return st.version;
        }
        return null;
    }
    Components.license = { fetchLicenseState, acceptLicense };
})();
