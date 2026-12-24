/* components/dir-browser.js — 目录浏览器（导航 / 选择 / 打开资源管理器）
 * E1/E2：自 app.js 原样拆出的模块（加载顺序由 templates/base.html 的 defer 顺序保证）。
 */
(function () {
    'use strict';
    const Core = window.SeedVR2Core = window.SeedVR2Core || {};
    const Components = window.SeedVR2Components = window.SeedVR2Components || {};
    const { t } = Core.i18n;
    const { api } = Core;
    const { toast } = Components.toast;

    // ===== 目录浏览器 =====
    /**
     * @var {Function|null} _dirBrowserCallback
     * @description 目录浏览器选择完成后的回调函数
     * @private
     */
    let _dirBrowserCallback = null;

    /**
     * @function openDirBrowser
     * @description 打开目录浏览器模态框，支持目录导航、选择、打开资源管理器
     * @param {string} currentPath - 初始显示的目录路径
     * @param {Function} callback - 选择目录后的回调函数，参数为选中的目录路径
     * @returns {void}
     */
    function openDirBrowser(currentPath, callback) {
        _dirBrowserCallback = callback;
        const pathInput = document.getElementById('dirBrowserPathInput');
        pathInput.value = currentPath || '';
        Components.modal.openModal('dirBrowserModal');
        loadDirListing(currentPath || '');

        // Go按钮：跳转到指定路径
        document.getElementById('dirBrowserGoBtn').onclick = () => {
            loadDirListing(pathInput.value.trim());
        };
        // 打开资源管理器按钮
        document.getElementById('dirBrowserOpenExplorerBtn').onclick = async () => {
            const p = pathInput.value.trim();
            if (!p) { toast(t('dir.enter_path'), 'warning'); return; }
            try {
                await api.post('/api/system/open-explorer', { path: p });
                toast(t('dir.opened'), 'success');
            } catch (err) {
                toast(t('dir.open_failed') + ': ' + err.message, 'error');
            }
        };
        // Enter键快速跳转
        pathInput.onkeydown = (e) => {
            if (e.key === 'Enter') loadDirListing(pathInput.value.trim());
        };
        // 选择按钮：确认选择并关闭
        document.getElementById('dirBrowserSelectBtn').onclick = () => {
            const selected = pathInput.value.trim();
            if (selected && _dirBrowserCallback) {
                _dirBrowserCallback(selected);
            }
            Components.modal.closeModal('dirBrowserModal');
        };
    }

    /**
     * @function loadDirListing
     * @description 加载指定路径的目录列表，显示驱动器、文件夹、父目录导航
     * @param {string} path - 要加载的目录路径
     * @returns {Promise<void>}
     * @private
     */
    async function loadDirListing(path) {
        const listEl = document.getElementById('dirBrowserList');
        const pathInput = document.getElementById('dirBrowserPathInput');

        // 清空并显示加载状态
        listEl.innerHTML = '';
        const loadingDiv = document.createElement('div');
        loadingDiv.className = 'sv-dir-loading';
        const spinner = document.createElement('span');
        spinner.className = 'sv-spinner sv-dir-spinner';
        loadingDiv.appendChild(spinner);
        const loadingText = document.createElement('span');
        loadingText.textContent = t('dir.loading');
        loadingDiv.appendChild(loadingText);
        listEl.appendChild(loadingDiv);

        try {
            const url = `/api/system/browse-dir?path=${encodeURIComponent(path)}`;
            const response = await fetch(url);
            if (!response.ok) {
                const err = await response.json().catch(() => ({ detail: 'Failed' }));
                listEl.innerHTML = '';
                const errorDiv = document.createElement('div');
                errorDiv.className = 'sv-dir-error';
                errorDiv.textContent = err.detail || t('dir.error');
                listEl.appendChild(errorDiv);
                return;
            }
            const data = await response.json();
            pathInput.value = data.current_path || path;

            // 清空列表
            listEl.innerHTML = '';
            let hasItems = false;

            // 父目录导航项（..)
            if (data.parent_path !== undefined && data.parent_path !== data.current_path) {
                hasItems = true;
                const itemDiv = document.createElement('div');
                itemDiv.className = 'dir-item sv-dir-item';
                itemDiv.dataset.path = data.parent_path || '';

                const icon = document.createElement('i');
                icon.className = 'bi bi-arrow-up-circle sv-text-muted';

                const nameSpan = document.createElement('span');
                nameSpan.className = 'sv-text-secondary';
                nameSpan.textContent = '..';

                itemDiv.appendChild(icon);
                itemDiv.appendChild(nameSpan);

                itemDiv.addEventListener('click', () => {
                    loadDirListing(itemDiv.dataset.path);
                });

                listEl.appendChild(itemDiv);
            }

            // 目录和驱动器列表
            for (const item of data.items) {
                hasItems = true;
                const iconClass = item.type === 'drive' ? 'bi-hdd' : 'bi-folder-fill';
                const iconColorClass = item.type === 'drive' ? 'sv-text-muted' : 'sv-text-warning';

                const itemDiv = document.createElement('div');
                itemDiv.className = 'dir-item sv-dir-item';
                itemDiv.dataset.path = item.path;

                const icon = document.createElement('i');
                icon.className = `bi ${iconClass} ${iconColorClass}`;

                const nameSpan = document.createElement('span');
                nameSpan.className = 'sv-text-primary';
                nameSpan.textContent = item.name;

                itemDiv.appendChild(icon);
                itemDiv.appendChild(nameSpan);

                itemDiv.addEventListener('click', () => {
                    loadDirListing(itemDiv.dataset.path);
                });

                listEl.appendChild(itemDiv);
            }

            // 空目录提示
            if (!hasItems) {
                const emptyDiv = document.createElement('div');
                emptyDiv.className = 'sv-dir-empty';
                emptyDiv.textContent = t('dir.empty');
                listEl.appendChild(emptyDiv);
            }
        } catch (err) {
            listEl.innerHTML = '';
            const errorDiv = document.createElement('div');
            errorDiv.className = 'sv-dir-error';
            errorDiv.textContent = err.message;
            listEl.appendChild(errorDiv);
        }
    }
    Components.dirBrowser = { openDirBrowser };
})();
