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
            const overlay = document.createElement('div');
            overlay.className = 'sv-modal-overlay';
            overlay.id = 'clearHistoryModal';
            SvVisibility.show(overlay, 'flex');
            overlay.innerHTML = (
                '<div class="sv-modal sv-modal-sm">' +
                '<div class="sv-modal-header">' +
                '<h3>' + t('history.clear') + '</h3>' +
                '<button class="sv-btn sv-btn-icon sv-btn-outline" aria-label="Close" data-modal-close="clearHistoryModal">' +
                '<i class="bi bi-x"></i></button>' +
                '</div>' +
                '<div class="sv-modal-body">' +
                '<p class="sv-clear-history-text">' + t('history.clear_confirm') + '</p>' +
                '<label class="sv-param-check">' +
                '<input type="checkbox" id="cbIncludeCompleted" class="sv-clear-history-chk">' +
                '<span class="sv-clear-history-label">' + t('history.clear_include_completed') + '</span>' +
                '</label>' +
                '</div>' +
                '<div class="sv-modal-footer">' +
                '<button class="sv-btn sv-btn-secondary" data-modal-close="clearHistoryModal">' + t('common.cancel') + '</button>' +
                '<button class="sv-btn sv-btn-danger" id="btnDoClearHistory">' + t('common.confirm') + '</button>' +
                '</div>' +
                '</div>'
            );
            document.body.appendChild(overlay);
            overlay.classList.add('show');

            const close = () => {
                overlay.classList.remove('show');
                overlay.remove();
                resolve({ includeCompleted: false, cancelled: true });
            };

            overlay.querySelectorAll('[data-modal-close="clearHistoryModal"]').forEach(function(b) {
                b.addEventListener('click', close);
            });
            overlay.addEventListener('click', function(e) {
                if (e.target === overlay) close();
            });

            document.getElementById('btnDoClearHistory').addEventListener('click', function() {
                var includeCompleted = document.getElementById('cbIncludeCompleted').checked;
                overlay.classList.remove('show');
                overlay.remove();
                resolve({ includeCompleted: includeCompleted, cancelled: false });
            });
        });
    }
    Components.historyActions = { deleteHistoryRecord, clearHistoryWithOptions };
})();
