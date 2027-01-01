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

    let _contextMenuRecordId = null;
    let _contextMenuOutputPath = null;
    let _menuPrevFocus = null;

    function showRowContextMenu(event, row) {
        if (!event || !row) return;
        event.preventDefault();
        const menu = document.getElementById('svContextMenu');
        if (!menu) return;

        _contextMenuRecordId = row.dataset ? row.dataset.recordId : (row.getAttribute ? row.getAttribute('data-record-id') : null);
        _contextMenuOutputPath = row.dataset ? row.dataset.output : (row.getAttribute ? row.getAttribute('data-output') : null);

        const openBtn = document.getElementById('ctxOpenOutputDir');
        if (openBtn) openBtn.disabled = !_contextMenuOutputPath;

        menu.classList.add('show');
        menu.setAttribute('aria-hidden', 'false');
        menu.setAttribute('role', 'menu');
        // 先显示再测量并夹取到视口内，避免屏幕边缘菜单越界不可见
        const w = menu.offsetWidth || 180;
        const h = menu.offsetHeight || 120;
        const left = Math.max(8, Math.min(event.clientX || 0, (window.innerWidth || 1280) - w - 8));
        const top = Math.max(8, Math.min(event.clientY || 0, (window.innerHeight || 800) - h - 8));
        menu.style.left = `${left}px`;
        menu.style.top = `${top}px`;
        _menuPrevFocus = document.activeElement;
        const items = enabledItems(menu);
        if (items.length && event.type === 'keydown') items[0].focus();
    }

    function enabledItems(menu) {
        return Array.prototype.slice.call(menu.querySelectorAll('button, [role="menuitem"]')).filter((el) => !el.disabled);
    }

    function closeContextMenu() {
        const menu = document.getElementById('svContextMenu');
        if (menu && menu.classList.contains('show')) {
            menu.classList.remove('show');
            menu.setAttribute('aria-hidden', 'true');
            if (_menuPrevFocus && typeof _menuPrevFocus.focus === 'function') _menuPrevFocus.focus();
            _menuPrevFocus = null;
        }
    }

    function getOutputDir(path) {
        if (!path) return '';
        const normalized = String(path).replace(/\\/g, '/');
        const lastSlash = normalized.lastIndexOf('/');
        if (lastSlash < 0) return '';
        if (lastSlash === 0) return '/';
        const dir = normalized.substring(0, lastSlash);
        return /^[A-Za-z]:$/.test(dir) ? dir + '/' : dir;
    }

    function initContextMenu() {
        const contextMenu = document.getElementById('svContextMenu');
        if (!contextMenu) return;

        document.addEventListener('click', (e) => {
            if (!contextMenu.contains(e.target)) closeContextMenu();
        });
        contextMenu.addEventListener('keydown', (e) => {
            const items = enabledItems(contextMenu);
            if (!items.length) return;
            const idx = items.indexOf(document.activeElement);
            if (e.key === 'ArrowDown') { e.preventDefault(); items[(idx + 1) % items.length].focus(); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); items[idx <= 0 ? items.length - 1 : idx - 1].focus(); }
            else if (e.key === 'Escape') { e.preventDefault(); closeContextMenu(); }
        });

        const bind = (id, fn) => { const el = document.getElementById(id); if (el) el.addEventListener('click', fn); };
        bind('ctxOpenOutputDir', async () => {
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
        bind('ctxRefreshRow', () => {
            const btnRefresh = document.getElementById('btnRefresh');
            if (btnRefresh) btnRefresh.click();
            closeContextMenu();
        });
        bind('ctxDeleteRecord', () => {
            const recordId = _contextMenuRecordId;
            closeContextMenu();
            if (!recordId) return;
            confirm(t('common.confirm'), t('history.delete_confirm'), async () => {
                try {
                    await api.delete(`/api/system/history/${encodeURIComponent(recordId)}`);
                    toast(t('history.record_deleted'), 'success');
                    const btnRefresh = document.getElementById('btnRefresh');
                    if (btnRefresh) btnRefresh.click();
                } catch (err) {
                    toast(t('common.delete') + ' ' + t('error.default') + ': ' + err.message, 'error');
                }
            });
        });
    }
    Components.contextMenu = { showRowContextMenu, closeContextMenu, initContextMenu, getOutputDir };
})();
