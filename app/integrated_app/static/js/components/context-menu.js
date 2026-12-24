/* components/context-menu.js — 历史记录右键菜单（打开产物目录 / 刷新 / 删除）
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

    // ===== 历史记录右键菜单 =====
    /**
     * @var {string|null} _contextMenuRecordId
     * @description 当前右键菜单关联的历史记录ID
     * @private
     */
    let _contextMenuRecordId = null;
    /**
     * @var {string|null} _contextMenuOutputPath
     * @description 当前右键菜单关联的输出文件路径
     * @private
     */
    let _contextMenuOutputPath = null;

    /**
     * @function showRowContextMenu
     * @description 显示历史记录行的右键上下文菜单
     * @param {MouseEvent} event - 鼠标右键事件对象
     * @param {HTMLElement} row - 历史记录行元素（需包含data-record-id和data-output属性）
     * @returns {void}
     */
    function showRowContextMenu(event, row) {
        event.preventDefault();
        const menu = document.getElementById('svContextMenu');
        if (!menu) return;

        _contextMenuRecordId = row.dataset ? row.dataset.recordId : row.getAttribute?.('data-record-id');
        _contextMenuOutputPath = row.dataset ? row.dataset.output : row.getAttribute?.('data-output');

        const openBtn = document.getElementById('ctxOpenOutputDir');
        if (openBtn) {
            openBtn.disabled = !_contextMenuOutputPath;
        }

        menu.style.left = `${event.clientX}px`;
        menu.style.top = `${event.clientY}px`;
        menu.classList.add('show');
        menu.setAttribute('aria-hidden', 'false');
    }

    /**
     * @function closeContextMenu
     * @description 关闭右键上下文菜单
     * @returns {void}
     */
    function closeContextMenu() {
        const menu = document.getElementById('svContextMenu');
        if (menu) {
            menu.classList.remove('show');
            menu.setAttribute('aria-hidden', 'true');
        }
    }

    /**
     * @function getOutputDir
     * @description 从文件路径中提取目录部分（规范化路径分隔符）
     * @param {string} path - 文件完整路径
     * @returns {string} 目录路径
     */
    function getOutputDir(path) {
        if (!path) return '';
        const normalized = path.replace(/\\/g, '/');
        const lastSlash = normalized.lastIndexOf('/');
        return lastSlash > 0 ? normalized.substring(0, lastSlash) : normalized;
    }

    function initContextMenu() {
        // 历史记录右键菜单交互
        const contextMenu = document.getElementById('svContextMenu');
        if (contextMenu) {
            document.addEventListener('click', (e) => {
                if (!contextMenu.contains(e.target)) closeContextMenu();
            });

            document.getElementById('ctxOpenOutputDir').addEventListener('click', async () => {
                const dir = getOutputDir(_contextMenuOutputPath);
                if (!dir) return;
                try {
                    await api.post('/api/system/open-explorer', { path: dir });
                    toast(t('dir.opened'), 'success');
                } catch (err) {
                    toast(t('dir.open_failed') + ': ' + err.message, 'error');
                }
                closeContextMenu();
            });

            document.getElementById('ctxRefreshRow').addEventListener('click', () => {
                const btnRefresh = document.getElementById('btnRefresh');
                if (btnRefresh) btnRefresh.click();
                closeContextMenu();
            });

            document.getElementById('ctxDeleteRecord').addEventListener('click', () => {
                closeContextMenu();
                if (!_contextMenuRecordId) return;
                confirm(t('common.confirm'), t('history.delete_confirm'), async () => {
                    try {
                        await api.delete(`/api/system/history/${_contextMenuRecordId}`);
                        toast(t('history.record_deleted'), 'success');
                        const btnRefresh = document.getElementById('btnRefresh');
                        if (btnRefresh) btnRefresh.click();
                    } catch (err) {
                        toast(t('common.delete') + ' ' + t('error.default') + ': ' + err.message, 'error');
                    }
                });
            });
        }
    }
    Components.contextMenu = { showRowContextMenu, closeContextMenu, initContextMenu };
})();
