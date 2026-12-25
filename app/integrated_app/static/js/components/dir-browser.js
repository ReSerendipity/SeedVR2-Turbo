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

    let _dirBrowserCallback = null;
    let _dirSeq = 0;
    let _dirAbort = null;

    function openDirBrowser(currentPath, callback) {
        _dirBrowserCallback = callback;
        const pathInput = document.getElementById('dirBrowserPathInput');
        const listEl = document.getElementById('dirBrowserList');
        if (!pathInput || !listEl) return;
        pathInput.value = currentPath || '';
        Components.modal.openModal('dirBrowserModal');
        loadDirListing(currentPath || '');

        const goBtn = document.getElementById('dirBrowserGoBtn');
        const explorerBtn = document.getElementById('dirBrowserOpenExplorerBtn');
        const selectBtn = document.getElementById('dirBrowserSelectBtn');
        if (goBtn) goBtn.onclick = () => loadDirListing(pathInput.value.trim());
        if (explorerBtn) explorerBtn.onclick = async () => {
            const p = pathInput.value.trim();
            if (!p) { toast(t('dir.enter_path'), 'warning'); return; }
            try {
                await api.post('/api/system/open-explorer', { path: p });
                toast(t('dir.opened'), 'success');
            } catch (err) {
                toast(t('dir.open_failed') + ': ' + err.message, 'error');
            }
        };
        pathInput.onkeydown = (e) => {
            if (e.key === 'Enter') { e.preventDefault(); loadDirListing(pathInput.value.trim()); }
        };
        listEl.onkeydown = (e) => {
            if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
            const items = Array.from(listEl.querySelectorAll('button.sv-dir-item'));
            if (!items.length) return;
            e.preventDefault();
            const idx = items.indexOf(document.activeElement);
            const next = e.key === 'ArrowDown'
                ? (idx + 1) % items.length
                : (idx <= 0 ? items.length - 1 : idx - 1);
            items[next].focus();
        };
        if (selectBtn) selectBtn.onclick = () => {
            const selected = pathInput.value.trim();
            if (selected && _dirBrowserCallback) _dirBrowserCallback(selected);
            Components.modal.closeModal('dirBrowserModal');
        };
    }

    async function loadDirListing(path) {
        const listEl = document.getElementById('dirBrowserList');
        const pathInput = document.getElementById('dirBrowserPathInput');
        if (!listEl || !pathInput) return;

        const seq = ++_dirSeq;
        if (_dirAbort) { try { _dirAbort.abort(); } catch (e) { /* ignore */ } }
        const ctrl = new AbortController();
        _dirAbort = ctrl;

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

        const renderError = (msg) => {
            if (seq !== _dirSeq) return;
            listEl.innerHTML = '';
            const errorDiv = document.createElement('div');
            errorDiv.className = 'sv-dir-error';
            errorDiv.textContent = msg || t('dir.error');
            listEl.appendChild(errorDiv);
        };

        const makeItem = (targetPath, label, iconClass, labelClass) => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'dir-item sv-dir-item';
            btn.dataset.path = targetPath || '';
            const icon = document.createElement('i');
            icon.className = iconClass;
            icon.setAttribute('aria-hidden', 'true');
            const nameSpan = document.createElement('span');
            nameSpan.className = labelClass;
            nameSpan.textContent = label;
            btn.appendChild(icon);
            btn.appendChild(nameSpan);
            btn.addEventListener('click', () => loadDirListing(btn.dataset.path));
            return btn;
        };

        try {
            const url = `/api/system/browse-dir?path=${encodeURIComponent(path)}`;
            const data = await api.get(url, { signal: ctrl.signal, timeoutMs: 30000 });
            if (seq !== _dirSeq || ctrl.signal.aborted) return;

            pathInput.value = data.current_path || path;
            listEl.innerHTML = '';
            let hasItems = false;

            if (data.parent_path !== undefined && data.parent_path !== data.current_path) {
                hasItems = true;
                listEl.appendChild(makeItem(data.parent_path || '', '..', 'bi bi-arrow-up-circle sv-text-muted', 'sv-text-secondary'));
            }
            for (const item of (Array.isArray(data.items) ? data.items : [])) {
                hasItems = true;
                const iconClass = item.type === 'drive' ? 'bi bi-hdd sv-text-muted' : 'bi bi-folder-fill sv-text-warning';
                listEl.appendChild(makeItem(item.path, item.name, iconClass, 'sv-text-primary'));
            }
            if (!hasItems) {
                const emptyDiv = document.createElement('div');
                emptyDiv.className = 'sv-dir-empty';
                emptyDiv.textContent = t('dir.empty');
                listEl.appendChild(emptyDiv);
            }
        } catch (err) {
            if (ctrl.signal.aborted || (err && err.name === 'AbortError')) return;
            renderError(err && err.message);
        }
    }
    Components.dirBrowser = { openDirBrowser };
})();
