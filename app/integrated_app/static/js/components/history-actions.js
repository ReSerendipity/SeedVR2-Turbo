/* components/history-actions.js — 历史记录删除确认 / 带选项清空弹窗
 * E1/E2：自 app.js 原样拆出的模块（加载顺序由 templates/base.html 的 defer 顺序保证）。
 */
(function () {
    'use strict';
    const Core = window.SeedVR2Core = window.SeedVR2Core || {};
    const Components = window.SeedVR2Components = window.SeedVR2Components || {};
    const { t } = Core.i18n;
    const { api } = Core;
    const { toast } = Components.toast;
    const { confirm } = Components.modal;

    // ===== 历史记录 =====
    /**
     * @function deleteHistoryRecord
     * @description 删除历史记录，弹出确认对话框后执行删除操作
     * @param {string} id - 历史记录ID
     * @returns {void}
     */
    async function deleteHistoryRecord(id) {
        confirm(t('history.delete_confirm_title'), t('history.delete_confirm_msg'), async () => {
            try {
                await api.delete(`/api/system/history/${id}`);
                toast(t('history.record_deleted'), 'success');
                // 触发页面刷新
                const btnRefresh = document.getElementById('btnRefresh');
                if (btnRefresh) btnRefresh.click();
            } catch (err) {
                toast(t('history.delete_failed') + ': ' + err.message, 'error');
            }
        });
    }

    /**
     * @function clearHistoryWithOptions
     * @description Show a clear history dialog with a checkbox option for completed records.
     * @returns {Promise<{includeCompleted: boolean, cancelled: boolean}>}
     */
    async function clearHistoryWithOptions() {
        return new Promise((resolve) => {
            const modalApi = (Components.modal) || {};
            const esc = (s) => Core.dom.escapeHtml(String(s == null ? '' : s));
            const overlay = document.createElement('div');
            overlay.className = 'sv-modal-overlay';
            overlay.id = 'clearHistoryModal';
            overlay.innerHTML = (
                '<div class="sv-modal sv-modal-sm" role="dialog" aria-modal="true" aria-labelledby="clearHistoryTitle">' +
                '<div class="sv-modal-header">' +
                '<h3 id="clearHistoryTitle">' + esc(t('history.clear')) + '</h3>' +
                '<button type="button" class="sv-btn sv-btn-icon sv-btn-outline" aria-label="' + esc(t('common.close')) + '" data-clear-cancel>' +
                '<i class="bi bi-x"></i></button>' +
                '</div>' +
                '<div class="sv-modal-body">' +
                '<p class="sv-clear-history-text">' + esc(t('history.clear_confirm')) + '</p>' +
                '<label class="sv-param-check">' +
                '<input type="checkbox" id="cbIncludeCompleted" class="sv-clear-history-chk">' +
                '<span class="sv-clear-history-label">' + esc(t('history.clear_include_completed')) + '</span>' +
                '</label>' +
                '</div>' +
                '<div class="sv-modal-footer">' +
                '<button type="button" class="sv-btn sv-btn-secondary" data-clear-cancel>' + esc(t('common.cancel')) + '</button>' +
                '<button type="button" class="sv-btn sv-btn-danger" data-clear-ok>' + esc(t('common.confirm')) + '</button>' +
                '</div>' +
                '</div>'
            );
            const card = overlay.firstElementChild;
            const prevFocus = document.activeElement;
            let settled = false;
            const finish = (result) => {
                if (settled) return;
                settled = true;
                if (modalApi.unregisterModalCloseHook) modalApi.unregisterModalCloseHook('clearHistoryModal');
                if (modalApi.releaseFocus) modalApi.releaseFocus(card);
                overlay.remove();
                if (prevFocus && typeof prevFocus.focus === 'function') prevFocus.focus();
                resolve(result);
            };
            const cancel = () => finish({ includeCompleted: false, cancelled: true });
            // 全局 ESC / closeModal 走同一钩子，不会遗留 DOM 或悬挂 Promise
            if (modalApi.registerModalCloseHook) modalApi.registerModalCloseHook('clearHistoryModal', cancel);

            overlay.querySelectorAll('[data-clear-cancel]').forEach((b) => b.addEventListener('click', cancel));
            overlay.addEventListener('click', (e) => { if (e.target === overlay) cancel(); });
            overlay.querySelector('[data-clear-ok]').addEventListener('click', () => {
                const includeCompleted = overlay.querySelector('#cbIncludeCompleted').checked;
                finish({ includeCompleted: includeCompleted, cancelled: false });
            });

            document.body.appendChild(overlay);
            overlay.classList.add('show');
            if (modalApi.trapFocus) modalApi.trapFocus(card);
        });
    }
    Components.historyActions = { deleteHistoryRecord, clearHistoryWithOptions };
})();
