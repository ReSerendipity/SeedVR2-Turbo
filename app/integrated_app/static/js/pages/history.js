/* SeedVR2 页面脚本 history（E3：由 templates/history.html 内联脚本原样外置，支持 ?v= immutable 缓存） */
document.addEventListener('DOMContentLoaded', () => {
    // E1：i18n 取词统一走 core/i18n（SeedVR2.t：单源 window.__I18N__、缺键 warn 一次）
    const tr = (key) => SeedVR2.t(key);
    let currentPage = 1;
    const pageSize = 20;
    let totalRecords = 0;
    // 当前视图（table / cards）：只渲染激活视图，避免每页双份 DOM（性能 D5）
    // ≤768px 时 CSS 强制卡片视图（表格隐藏），初值必须跟随，否则首屏只渲染表格 → 空白
    const compactQuery = window.matchMedia('(max-width: 768px)');
    let currentView = compactQuery.matches ? 'cards' : 'table';
    // 当前范围（active / recycle）：回收站视图只渲染表格 + 恢复/彻底清除（B8）
    let currentScope = 'active';
    let lastRecords = null;
    let lastTableHtml = '';
    let lastCardsHtml = '';
    // 请求序号守卫：防止慢的旧筛选/翻页响应覆盖新结果或旧错误覆盖成功表格
    let _loadSeq = 0;
    // 统计只在首屏与手动「刷新」时拉取，翻页/筛选不再重算全库聚合
    let statsLoaded = false;

    // 事件委托：右键菜单
    document.getElementById('historyBody').addEventListener('contextmenu', (e) => {
        const row = e.target.closest('.sv-history-row');
        if (row) {
            e.preventDefault();
            SeedVR2.showRowContextMenu(e, row);
        }
    });

    // E1：字节格式化统一到 core/format（原页面内重复实现已删除）
    const formatBytes = (bytes) => window.SeedVR2Core.format.formatBytesShort(bytes);

    /** 成本可见性统计（P1-1）：拉取全库聚合并填充统计卡片 */
    async function loadStatistics() {
        try {
            const stats = await SeedVR2.api.get('/api/system/history/statistics');
            if (!stats) return;
            const el = (id) => document.getElementById(id);
            if (el('statTotalRecords')) el('statTotalRecords').textContent = String(stats.total_records ?? 0);
            const totalSec = stats.total_processing_time || 0;
            if (el('statTotalTime')) {
                el('statTotalTime').textContent = totalSec >= 3600
                    ? `${(totalSec / 3600).toFixed(1)} h`
                    : `${Math.round(totalSec)} s`;
            }
            if (el('statTotalOutput')) el('statTotalOutput').textContent = formatBytes(stats.total_output_bytes || 0);
            if (el('statAvgTime')) el('statAvgTime').textContent = `${stats.avg_processing_time || 0} s`;
        } catch (e) { console.warn('loadStatistics failed:', e); }
    }

    async function loadHistory(page = 1) {
        const seq = ++_loadSeq;
        currentPage = page;
        if (currentScope === 'recycle') return loadRecycle(page, seq);
        if (!statsLoaded) {
            statsLoaded = true;
            loadStatistics();
        }
        const loadingEl = document.getElementById('historyLoading');
        if (loadingEl) loadingEl.classList.add('htmx-request');
        const taskType = document.getElementById('filterType').value;
        const status = document.getElementById('filterStatus').value;
        const search = document.getElementById('searchInput').value.trim();
        const [sortBy, sortDir] = (document.getElementById('sortOrder').value || 'created_at:desc').split(':');

        let url = `/api/system/history?page=${page}&page_size=${pageSize}`
            + `&order_by=${encodeURIComponent(sortBy)}&order_dir=${encodeURIComponent(sortDir)}`;
        if (taskType) url += `&task_type=${taskType}`;
        if (status) url += `&status=${status}`;
        if (search) url += `&search=${encodeURIComponent(search)}`;

        try {
            const data = await SeedVR2.api.get(url);
            if (seq !== _loadSeq) return;

            const records = data.records || [];
            totalRecords = data.total || 0;
            lastRecords = records;
            const totalPages = Math.ceil(totalRecords / pageSize) || 1;

            const tbody = document.getElementById('historyBody');

            if (records.length === 0) {
                tbody.innerHTML = `
                    <tr class="empty-row">
                        <td colspan="8">
                            <div class="sv-empty-state sv-empty-illustrated">
                                <div class="empty-icon"><i class="bi bi-film"></i></div>
                                <div class="empty-title">${tr('history.no_records')}</div>
                                <div class="empty-desc">${tr('history.no_records_desc')}</div>
                                <a href="/restore" class="sv-btn sv-btn-primary sv-btn-sm sv-mt-3">
                                    <i class="bi bi-lightning-charge"></i> ${tr('nav.restore')}
                                </a>
                            </div>
                        </td>
                    </tr>`;
                const cardsEl = document.getElementById('historyCards');
                if (cardsEl) {
                    cardsEl.innerHTML = `
                        <div class="sv-empty-state sv-empty-illustrated">
                            <div class="empty-icon"><i class="bi bi-film"></i></div>
                            <div class="empty-title">${tr('history.no_records')}</div>
                            <div class="empty-desc">${tr('history.no_records_desc')}</div>
                            <a href="/restore" class="sv-btn sv-btn-primary sv-btn-sm sv-mt-3">
                                <i class="bi bi-lightning-charge"></i> ${tr('nav.restore')}
                            </a>
                        </div>`;
                }
                lastTableHtml = '';
                lastCardsHtml = '';
                SvVisibility.hide(document.getElementById('pagination'));
                updateSelection();
                return;
            }

            const tableHtml = records.map(r => {
                const statusMap = {
                    pending: { badge: 'sv-badge-pending', text: tr('status.pending') },
                    processing: { badge: 'sv-badge-processing', text: tr('status.processing') },
                    completed: { badge: 'sv-badge-completed', text: tr('status.completed') },
                    failed: { badge: 'sv-badge-failed', text: tr('status.failed') },
                };
                const s = statusMap[r.status] || { badge: 'sv-badge-secondary', text: SeedVR2.escapeHtml(r.status) };
                const typeIcon = r.task_type === 'video' ? 'bi-play-circle' : 'bi-image';
                const fileName = SeedVR2.escapeHtml(SeedVR2.displayFileName(r));
                const procTime = r.processing_time > 0 ? `${r.processing_time.toFixed(1)}s` : '--';
                const safeId = SeedVR2.escapeHtml(String(r.id));
                const safeOutput = SeedVR2.escapeHtml(r.output_file || '');
                const safeInputFile = SeedVR2.escapeHtml(r.input_file || '');
                const safeModelSize = r.model_size ? SeedVR2.escapeHtml(r.model_size.toUpperCase()) : '--';
                const safeTaskType = SeedVR2.escapeHtml(r.task_type);

                const cancelButton = (r.status === 'pending' || r.status === 'processing')
                    ? `<button type="button" class="sv-btn sv-btn-sm sv-btn-outline btn-cancel-record" data-record-id="${safeId}"
                            title="${tr('common.cancel')}" aria-label="${tr('common.cancel')}">
                        <i class="bi bi-x-circle"></i>
                    </button>`
                    : '';

                return `
                    <tr data-record-id="${safeId}" data-output="${safeOutput}" class="sv-history-row">
                        <td class="sv-history-check-cell">
                            <input type="checkbox" class="row-select" data-record-id="${safeId}" aria-label="${tr('history.select_row')}">
                        </td>
                        <td>${safeId}</td>
                        <td><i class="bi ${typeIcon} sv-mr-1"></i>${safeTaskType === 'video' ? tr('history.video') : tr('history.image')}</td>
                        <td class="sv-history-file-cell" title="${safeInputFile}">
                            ${(r.task_type === 'image' && r.status === 'completed' && r.output_file)
                                ? `<span class="sv-history-card-thumb sv-history-thumb-inline"><img src="/api/system/history/${safeId}/thumb" alt="" loading="lazy"></span>`
                                : `<span class="sv-history-card-thumb sv-history-thumb-inline"><i class="bi ${typeIcon}" aria-hidden="true"></i></span>`}
                            <span class="sv-history-file-name">${fileName}</span>
                        </td>
                        <td>${safeModelSize}</td>
                        <td><span class="sv-badge ${s.badge}">${s.text}</span></td>
                        <td>${SeedVR2.formatTimestamp(r.created_at)}</td>
                        <td>
                            <div class="sv-flex sv-gap-1">
                                ${r.status === 'completed' && r.output_file ? `<a href="/api/system/history/${safeId}/download" class="sv-btn sv-btn-sm sv-btn-outline" data-tooltip="${tr('common.download')}" aria-label="${tr('common.download')}"><i class="bi bi-download"></i></a>` : ''}
                                ${cancelButton}
                                <button class="sv-btn sv-btn-sm sv-btn-outline btn-delete-record" data-record-id="${safeId}" data-tooltip="${tr('common.delete')}" aria-label="${tr('common.delete')}">
                                    <i class="bi bi-trash"></i>
                                </button>
                                <button class="sv-btn sv-btn-sm sv-btn-outline btn-more-actions" data-record-id="${safeId}" data-output="${safeOutput}" data-tooltip="${tr('history.more_actions')}" aria-label="${tr('history.more_actions')}">
                                    <i class="bi bi-three-dots-vertical"></i>
                                </button>
                            </div>
                        </td>
                    </tr>`;
            }).join('');

            // 卡片视图 HTML 只缓存为字符串，不插入未激活 DOM；切换视图零网络请求
            const cardsHtml = records.map(r => {
                    const statusMap = {
                        pending: { badge: 'sv-badge-pending', text: tr('status.pending') },
                        processing: { badge: 'sv-badge-processing', text: tr('status.processing') },
                        completed: { badge: 'sv-badge-completed', text: tr('status.completed') },
                        failed: { badge: 'sv-badge-failed', text: tr('status.failed') },
                    };
                    const s = statusMap[r.status] || { badge: 'sv-badge-secondary', text: SeedVR2.escapeHtml(r.status) };
                    const typeIcon = r.task_type === 'video' ? 'bi-camera-video' : 'bi-image';
                    const fileName = SeedVR2.escapeHtml(SeedVR2.displayFileName(r));
                    const procTime = r.processing_time > 0 ? `${r.processing_time.toFixed(1)}s` : '--';
                    const safeId = SeedVR2.escapeHtml(String(r.id));
                    const safeOutput = SeedVR2.escapeHtml(r.output_file || '');
                    const safeInputFile = SeedVR2.escapeHtml(r.input_file || '');
                    const safeModelSize = r.model_size ? SeedVR2.escapeHtml(r.model_size.toUpperCase()) : '--';

                    const cancelButton = (r.status === 'pending' || r.status === 'processing')
                        ? `<button type="button" class="sv-btn sv-btn-sm sv-btn-outline btn-cancel-record" data-record-id="${safeId}"
                                title="${tr('common.cancel')}" aria-label="${tr('common.cancel')}">
                            <i class="bi bi-x-circle"></i>
                        </button>`
                        : '';

                    const thumbHtml = (r.task_type === 'image' && r.status === 'completed' && r.output_file)
                        ? `<div class="sv-history-card-thumb"><img src="/api/system/history/${safeId}/thumb" alt="${fileName}" loading="lazy"></div>`
                        : `<div class="sv-history-card-thumb"><i class="bi ${typeIcon}"></i></div>`;

                    return `
                        <div class="sv-history-card" data-record-id="${safeId}" data-output="${safeOutput}">
                            ${thumbHtml}
                            <div class="sv-history-card-body">
                                <div class="sv-history-card-name" title="${safeInputFile}">${fileName}</div>
                                <div class="sv-history-card-meta">
                                    <span class="sv-badge ${s.badge}">${s.text}</span>
                                    <span>${safeModelSize} · ${procTime}</span>
                                </div>
                                <div class="sv-history-card-time">${SeedVR2.formatTimestamp(r.created_at)}</div>
                            </div>
                            <div class="sv-history-card-actions">
                                ${r.status === 'completed' && r.output_file ? `<a href="/api/system/history/${safeId}/download" class="sv-btn sv-btn-sm sv-btn-outline" aria-label="${tr('common.download')}"><i class="bi bi-download"></i></a>` : ''}
                                ${cancelButton}
                                <button class="sv-btn sv-btn-sm sv-btn-outline btn-delete-record" data-record-id="${safeId}" aria-label="${tr('common.delete')}">
                                    <i class="bi bi-trash"></i>
                                </button>
                                <button class="sv-btn sv-btn-sm sv-btn-outline btn-more-actions" data-record-id="${safeId}" data-output="${safeOutput}" aria-label="${tr('history.more_actions')}">
                                    <i class="bi bi-three-dots-vertical"></i>
                                </button>
                            </div>
                        </div>`;
            }).join('');
            lastTableHtml = tableHtml;
            lastCardsHtml = cardsHtml;
            applyHistoryViewHtml();

            // 分页
            const paginationEl = document.getElementById('pagination');
            SvVisibility.show(paginationEl, 'flex');
            document.getElementById('pageInfo').textContent = `${currentPage} / ${totalPages}`;
            document.getElementById('btnPrevPage').disabled = currentPage <= 1;
            document.getElementById('btnNextPage').disabled = currentPage >= totalPages;
            updateSelection();

        } catch (err) {
            if (seq !== _loadSeq) return;
            const cardsOnErr = document.getElementById('historyCards');
            if (cardsOnErr) cardsOnErr.innerHTML = `<div class="sv-empty-state"><div class="empty-title">${tr('history.load_failed')}</div><div class="empty-desc">${SeedVR2.escapeHtml(err.message)}</div></div>`;
            document.getElementById('historyBody').innerHTML = `
                <tr class="empty-row">
                    <td colspan="8">
                        <div class="sv-empty-state">
                            <div class="empty-icon"><i class="bi bi-exclamation-triangle"></i></div>
                            <div class="empty-title">${tr('history.load_failed')}</div>
                            <div class="empty-desc">${SeedVR2.escapeHtml(err.message)}</div>
                            <button class="sv-btn sv-btn-primary sv-btn-sm sv-mt-3 btn-retry-load" data-page="1">
                                <i class="bi bi-arrow-clockwise"></i> ${tr('common.retry')}
                            </button>
                        </div>
                    </td>
                </tr>`;
            // 事件委托：重试按钮
            document.getElementById('historyBody').querySelector('.btn-retry-load')?.addEventListener('click', (e) => {
                const page = parseInt(e.currentTarget.dataset.page || '1', 10);
                loadHistory(page);
            });
        } finally {
            if (seq === _loadSeq && loadingEl) loadingEl.classList.remove('htmx-request');
        }
    }

    // 事件绑定
    document.getElementById('btnPrevPage').addEventListener('click', () => loadHistory(currentPage - 1));
    document.getElementById('btnNextPage').addEventListener('click', () => loadHistory(currentPage + 1));
    document.getElementById('filterType').addEventListener('change', () => loadHistory(1));
    document.getElementById('filterStatus').addEventListener('change', () => loadHistory(1));

    // 表格 / 卡片视图切换
    const historyRoot = document.getElementById('historyRoot');
    const btnViewTable = document.getElementById('btnViewTable');
    const btnViewCards = document.getElementById('btnViewCards');
    function applyHistoryViewHtml() {
        const tbody = document.getElementById('historyBody');
        const cardsEl = document.getElementById('historyCards');
        if (!tbody) return;
        if (currentView === 'table') {
            tbody.innerHTML = lastTableHtml;
            if (cardsEl) cardsEl.innerHTML = '';
            SeedVR2.guardBrokenThumbs(tbody, 'bi-image');
        } else {
            tbody.innerHTML = '';
            if (cardsEl) {
                cardsEl.innerHTML = lastCardsHtml;
                SeedVR2.guardBrokenThumbs(cardsEl, 'bi-image');
            }
        }
    }

    function setHistoryView(mode) {
        const cardsMode = mode === 'cards';
        currentView = cardsMode ? 'cards' : 'table';
        historyRoot.classList.toggle('sv-history-root-cards', cardsMode);
        btnViewTable.classList.toggle('active', !cardsMode);
        btnViewCards.classList.toggle('active', cardsMode);
        // 视图切换后按新视图重渲染（只渲染激活视图，不重复拉统计）
        if (lastRecords && currentScope === 'active') applyHistoryViewHtml();
    }
    btnViewTable.addEventListener('click', () => setHistoryView('table'));
    btnViewCards.addEventListener('click', () => setHistoryView('cards'));
    // 跨 ≤768px 断点（缩窗/旋转屏幕/分屏）时同步视图并重绘，避免 CSS 隐藏表格后卡片未渲染
    const onCompactChange = (ev) => {
        const next = ev.matches ? 'cards' : 'table';
        if (next !== currentView) setHistoryView(next);
    };
    if (typeof compactQuery.addEventListener === 'function') compactQuery.addEventListener('change', onCompactChange);
    else if (typeof compactQuery.addListener === 'function') compactQuery.addListener(onCompactChange);

    // 首屏就按实际视图落 class（移动端默认卡片），与 setHistoryView 保持同一套状态
    if (currentView === 'cards') {
        historyRoot.classList.add('sv-history-root-cards');
        btnViewTable.classList.remove('active');
        btnViewCards.classList.add('active');
    }

    // 搜索（500ms 防抖，替代原 HTMX keyup 触发）
    let searchTimer = null;
    document.getElementById('searchInput').addEventListener('input', () => {
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => loadHistory(1), 500);
    });

    // 刷新
    document.getElementById('btnRefresh').addEventListener('click', () => {
        statsLoaded = false; // 手动刷新时重算统计
        loadHistory(currentPage);
    });

    // 排序（D5）：后端 order_by/order_dir 白名单，前端只做选择与回填
    document.getElementById('sortOrder').addEventListener('change', () => loadHistory(1));

    // ===== 批量选择删除（D5）：勾选当前页记录 → 一条 DELETE 批量软删除 =====
    const btnDeleteSelected = document.getElementById('btnDeleteSelected');
    const chkSelectAll = document.getElementById('chkSelectAll');

    /** 当前页已勾选的记录 id（按 DOM 顺序） */
    function selectedRowIds() {
        return Array.from(document.querySelectorAll('#historyBody .row-select:checked'))
            .map((cb) => cb.dataset.recordId);
    }

    /** 同步「删除所选」按钮的计数/可见性与表头全选框的三态 */
    function updateSelection() {
        const ids = selectedRowIds();
        const total = document.querySelectorAll('#historyBody .row-select').length;
        const cnt = document.getElementById('selectedCount');
        if (cnt) cnt.textContent = String(ids.length);
        SvVisibility.set(btnDeleteSelected, currentScope === 'active' && ids.length > 0);
        if (chkSelectAll) {
            chkSelectAll.checked = total > 0 && ids.length === total;
            chkSelectAll.indeterminate = ids.length > 0 && ids.length < total;
        }
    }

    chkSelectAll.addEventListener('change', () => {
        document.querySelectorAll('#historyBody .row-select').forEach((cb) => {
            cb.checked = chkSelectAll.checked;
        });
        updateSelection();
    });

    document.getElementById('historyBody').addEventListener('change', (e) => {
        if (e.target.classList.contains('row-select')) updateSelection();
    });

    btnDeleteSelected.addEventListener('click', async () => {
        const ids = selectedRowIds();
        if (!ids.length) return;
        const ok = await SeedVR2.confirmAsync(
            tr('history.delete_selected_confirm_title'),
            tr('history.delete_selected_confirm_msg').replace('{n}', String(ids.length)),
            { danger: true }
        );
        if (!ok) return;
        try {
            const qs = ids.map((id) => `record_ids=${encodeURIComponent(id)}`).join('&');
            const res = await SeedVR2.api.delete(`/api/system/history?${qs}`);
            const count = (res && res.deleted_count != null) ? res.deleted_count : ids.length;
            SeedVR2.toast(tr('history.batch_deleted').replace('{n}', String(count)), 'success');
            loadHistory(currentPage);
        } catch (err) {
            SeedVR2.toast(tr('history.clear_failed') + ': ' + err.message, 'error');
        }
    });

    // 取消任务：统一走 api.post（自动带 X-CSRF-Token 并支持 403 自愈），不再依赖 HTMX。
    async function cancelHistoryRecord(btn) {
        const id = btn.dataset.recordId || (btn.closest('[data-record-id]') && btn.closest('[data-record-id]').dataset.recordId);
        if (!id || btn.disabled) return;
        btn.disabled = true;
        try {
            await SeedVR2.api.post('/api/system/history/' + encodeURIComponent(id) + '/cancel', {});
            SeedVR2.toast(tr('task.canceled'), 'info');
            setTimeout(() => loadHistory(currentPage), 200);
        } catch (err) {
            SeedVR2.toast(tr('restore.cancel_failed') + ': ' + (err && err.message ? err.message : err), 'error', 8000);
            btn.disabled = false;
        }
    }

    // 使用事件委托处理删除按钮点击
    document.getElementById('historyBody').addEventListener('click', (e) => {
        const cancelBtn = e.target.closest('.btn-cancel-record');
        if (cancelBtn) { cancelHistoryRecord(cancelBtn); return; }
        const btn = e.target.closest('.btn-delete-record');
        if (btn) {
            const recordId = btn.dataset.recordId;
            if (recordId) {
                SeedVR2.deleteHistoryRecord(recordId);
            }
        }
        // 更多操作按钮 → 触发右键菜单
        const moreBtn = e.target.closest('.btn-more-actions');
        if (moreBtn) {
            const fakeRow = { dataset: { recordId: moreBtn.dataset.recordId, output: moreBtn.dataset.output } };
            const fakeEvent = { preventDefault: () => {}, clientX: moreBtn.getBoundingClientRect().right, clientY: moreBtn.getBoundingClientRect().bottom };
            SeedVR2.showRowContextMenu(fakeEvent, fakeRow);
        }
    });

    // 卡片视图同样使用事件委托处理删除和更多操作
    document.getElementById('historyCards').addEventListener('click', (e) => {
        const cancelBtn = e.target.closest('.btn-cancel-record');
        if (cancelBtn) { cancelHistoryRecord(cancelBtn); return; }
        // 移动端回收站也走卡片视图，恢复/彻底清除同样在这里委托
        const restoreBtn = e.target.closest('.btn-recycle-restore');
        if (restoreBtn && restoreBtn.dataset.recordId) {
            restoreRecycledRecord(restoreBtn.dataset.recordId);
            return;
        }
        const purgeBtn = e.target.closest('.btn-recycle-purge');
        if (purgeBtn && purgeBtn.dataset.recordId) {
            purgeRecycledRecord(purgeBtn.dataset.recordId);
            return;
        }
        const btn = e.target.closest('.btn-delete-record');
        if (btn && btn.dataset.recordId) {
            SeedVR2.deleteHistoryRecord(btn.dataset.recordId);
        }
        const moreBtn = e.target.closest('.btn-more-actions');
        if (moreBtn) {
            const fakeRow = { dataset: { recordId: moreBtn.dataset.recordId, output: moreBtn.dataset.output } };
            const fakeEvent = { preventDefault: () => {}, clientX: moreBtn.getBoundingClientRect().right, clientY: moreBtn.getBoundingClientRect().bottom };
            SeedVR2.showRowContextMenu(fakeEvent, fakeRow);
        }
    });

    document.getElementById('btnClearHistory').addEventListener('click', async () => {
        try {
            const result = await SeedVR2.clearHistoryWithOptions();
            if (!result || result.cancelled) return;
            // 收集要清除的状态
            const statuses = ['failed', 'cancelled', 'pending', 'processing'];
            if (result.includeCompleted) {
                statuses.push('completed');
            }
            let totalDeleted = 0;
            for (const s of statuses) {
                const res = await SeedVR2.api.delete(`/api/system/history?status=${s}`);
                totalDeleted += (res && res.deleted_count) || 0;
            }
            SeedVR2.toast(
                tr('history.cleared') + ` ${totalDeleted} ` + tr('history.records'),
                'success'
            );
            loadHistory(1);
        } catch (err) {
            SeedVR2.toast(tr('history.clear_failed') + ': ' + err.message, 'error');
        }
    });

    // ===== 回收站视图（B8）：列表 / 恢复 / 彻底清除 =====
    /**
     * 回收站列表：GET /api/system/history/recycle。
     * 删除默认是软删除（进回收站），本视图是「误删可恢复」的唯一入口；
     * 彻底清除走 DELETE /api/system/history/{id}?hard=true（连带清理产物文件）。
     */
    async function loadRecycle(page = 1, seqArg) {
        const seq = (typeof seqArg === 'number') ? seqArg : ++_loadSeq;
        currentPage = page;
        const loadingEl = document.getElementById('historyLoading');
        if (loadingEl) loadingEl.classList.add('htmx-request');
        const tbody = document.getElementById('historyBody');
        try {
            const data = await SeedVR2.api.get(`/api/system/history/recycle?page=${page}&page_size=${pageSize}`);
            if (seq !== _loadSeq) return;
            const records = data.records || [];
            totalRecords = data.total || 0;
            lastRecords = records;

            if (records.length === 0) {
                tbody.innerHTML = `
                    <tr class="empty-row">
                        <td colspan="8">
                            <div class="sv-empty-state sv-empty-illustrated">
                                <div class="empty-icon"><i class="bi bi-trash3"></i></div>
                                <div class="empty-title">${tr('history.recycle_empty')}</div>
                                <div class="empty-desc">${tr('history.recycle_empty_desc')}</div>
                            </div>
                        </td>
                    </tr>`;
                const cardsEl = document.getElementById('historyCards');
                if (cardsEl) {
                    cardsEl.innerHTML = `
                        <div class="sv-empty-state sv-empty-illustrated">
                            <div class="empty-icon"><i class="bi bi-trash3"></i></div>
                            <div class="empty-title">${tr('history.recycle_empty')}</div>
                            <div class="empty-desc">${tr('history.recycle_empty_desc')}</div>
                        </div>`;
                }
                lastTableHtml = '';
                lastCardsHtml = '';
                SvVisibility.hide(document.getElementById('pagination'));
                updateSelection();
                return;
            }

            tbody.innerHTML = records.map((r) => {
                const safeId = SeedVR2.escapeHtml(String(r.id));
                const safeInputFile = SeedVR2.escapeHtml(r.input_file || '');
                const fileName = SeedVR2.escapeHtml(SeedVR2.displayFileName(r));
                const typeIcon = r.task_type === 'video' ? 'bi-play-circle' : 'bi-image';
                const safeType = r.task_type === 'video' ? tr('history.video') : tr('history.image');
                const safeModelSize = r.model_size ? SeedVR2.escapeHtml(r.model_size.toUpperCase()) : '--';
                return `
                    <tr data-record-id="${safeId}" class="sv-history-row">
                        <td>${safeId}</td>
                        <td><i class="bi ${typeIcon} sv-mr-1"></i>${safeType}</td>
                        <td class="sv-history-file-cell" title="${safeInputFile}">
                            <span class="sv-history-card-thumb sv-history-thumb-inline"><i class="bi ${typeIcon}" aria-hidden="true"></i></span>
                            <span class="sv-history-file-name">${fileName}</span>
                        </td>
                        <td>${safeModelSize}</td>
                        <td><span class="sv-badge sv-badge-secondary">${tr('history.recycled')}</span></td>
                        <td>${SeedVR2.formatTimestamp(r.deleted_at || r.created_at)}</td>
                        <td>
                            <div class="sv-flex sv-gap-1">
                                <button class="sv-btn sv-btn-sm sv-btn-primary btn-recycle-restore" data-record-id="${safeId}"
                                        data-tooltip="${tr('history.restore')}" aria-label="${tr('history.restore')}">
                                    <i class="bi bi-arrow-counterclockwise"></i>
                                </button>
                                <button class="sv-btn sv-btn-sm sv-btn-danger btn-recycle-purge" data-record-id="${safeId}"
                                        data-tooltip="${tr('history.purge')}" aria-label="${tr('history.purge')}">
                                    <i class="bi bi-trash3"></i>
                                </button>
                            </div>
                        </td>
                    </tr>`;
            }).join('');

            // ≤768px 时 CSS 强制卡片视图（表格隐藏），回收站同样要渲染卡片，否则只剩空白
            const recycleCardsEl = document.getElementById('historyCards');
            if (recycleCardsEl) {
                recycleCardsEl.innerHTML = records.map((r) => {
                    const safeId = SeedVR2.escapeHtml(String(r.id));
                    const fileName = SeedVR2.escapeHtml(SeedVR2.displayFileName(r));
                    const typeIcon = r.task_type === 'video' ? 'bi-camera-video' : 'bi-image';
                    return `
                        <div class="sv-history-card" data-record-id="${safeId}">
                            <div class="sv-history-card-thumb"><i class="bi ${typeIcon}"></i></div>
                            <div class="sv-history-card-body">
                                <div class="sv-history-card-name">${fileName}</div>
                                <div class="sv-history-card-meta">
                                    <span class="sv-badge sv-badge-secondary">${tr('history.recycled')}</span>
                                </div>
                                <div class="sv-history-card-time">${SeedVR2.formatTimestamp(r.deleted_at || r.created_at)}</div>
                            </div>
                            <div class="sv-history-card-actions">
                                <button class="sv-btn sv-btn-sm sv-btn-primary btn-recycle-restore" data-record-id="${safeId}" aria-label="${tr('history.restore')}">
                                    <i class="bi bi-arrow-counterclockwise"></i>
                                </button>
                                <button class="sv-btn sv-btn-sm sv-btn-danger btn-recycle-purge" data-record-id="${safeId}" aria-label="${tr('history.purge')}">
                                    <i class="bi bi-trash3"></i>
                                </button>
                            </div>
                        </div>`;
                }).join('');
            }

            const totalPages = Math.ceil(totalRecords / pageSize) || 1;
            SvVisibility.show(document.getElementById('pagination'), 'flex');
            document.getElementById('pageInfo').textContent = `${currentPage} / ${totalPages}`;
            document.getElementById('btnPrevPage').disabled = currentPage <= 1;
            document.getElementById('btnNextPage').disabled = currentPage >= totalPages;
            updateSelection();
        } catch (err) {
            if (seq !== _loadSeq) return;
            const cardsErr = document.getElementById('historyCards');
            if (cardsErr) cardsErr.innerHTML = `<div class="sv-empty-state"><div class="empty-title">${tr('history.load_failed')}</div></div>`;
            tbody.innerHTML = `
                <tr class="empty-row">
                    <td colspan="8">
                        <div class="sv-empty-state">
                            <div class="empty-icon"><i class="bi bi-exclamation-triangle"></i></div>
                            <div class="empty-title">${tr('history.load_failed')}</div>
                            <div class="empty-desc">${SeedVR2.escapeHtml(err.message)}</div>
                        </div>
                    </td>
                </tr>`;
        } finally {
            if (seq === _loadSeq && loadingEl) loadingEl.classList.remove('htmx-request');
        }
    }

    /** 从回收站恢复单条记录（POST /recycle/restore?record_ids=） */
    async function restoreRecycledRecord(id) {
        try {
            await SeedVR2.api.post(`/api/system/history/recycle/restore?record_ids=${encodeURIComponent(id)}`, {});
            SeedVR2.toast(tr('history.restored'), 'success');
            statsLoaded = false;
            loadRecycle(currentPage);
        } catch (err) {
            SeedVR2.toast(tr('history.restore_failed') + ': ' + err.message, 'error');
        }
    }

    /** 彻底清除单条回收站记录（DELETE /{id}?hard=true，连带清理产物文件） */
    async function purgeRecycledRecord(id) {
        const ok = await SeedVR2.confirmAsync(
            tr('history.purge_confirm_title'),
            tr('history.purge_confirm_msg'),
            { danger: true }
        );
        if (!ok) return;
        try {
            await SeedVR2.api.delete(`/api/system/history/${encodeURIComponent(id)}?hard=true`);
            SeedVR2.toast(tr('history.purged'), 'success');
            loadRecycle(currentPage);
        } catch (err) {
            SeedVR2.toast(tr('history.purge_failed') + ': ' + err.message, 'error');
        }
    }

    const btnScopeActive = document.getElementById('btnScopeActive');
    const btnScopeRecycle = document.getElementById('btnScopeRecycle');
    const btnPurgeRecycle = document.getElementById('btnPurgeRecycle');
    const btnClearHistoryEl = document.getElementById('btnClearHistory');
    const historyStatsEl = document.getElementById('historyStats');
    const historySearchBox = document.querySelector('.sv-history-toolbar .search-box');
    const historyFilterType = document.getElementById('filterType');
    const historyFilterStatus = document.getElementById('filterStatus');
    const historySort = document.getElementById('sortOrder');

    /**
     * 切换「历史 / 回收站」范围。
     * 回收站没有搜索/类型/状态筛选与统计口径，故这些控件在回收站视图下隐藏，
     * 视图固定为表格（卡片/表格切换只对历史列表有意义）。
     * @param {'active'|'recycle'} next
     */
    function setScope(next) {
        currentScope = next === 'recycle' ? 'recycle' : 'active';
        const recycle = currentScope === 'recycle';
        btnScopeActive.classList.toggle('active', !recycle);
        btnScopeRecycle.classList.toggle('active', recycle);
        // 回收站视图隐藏：统计（只对历史列表有意义）、搜索/筛选/排序、清空按钮；
        // 同时收起勾选列（回收站逐条恢复/彻底清除，不做批量选择）
        [historyStatsEl, historySearchBox, historyFilterType, historyFilterStatus, historySort]
            .forEach((el) => { if (el) SvVisibility.set(el, !recycle); });
        SvVisibility.set(btnClearHistoryEl, !recycle);
        SvVisibility.set(btnPurgeRecycle, recycle);
        historyRoot.classList.toggle('sv-history-recycle', recycle);
        if (recycle) { lastTableHtml = ''; lastCardsHtml = ''; }
        if (recycle) {
            // 移动端 CSS 只认卡片视图，切范围时视图跟随，避免整页空白
            currentView = compactQuery.matches ? 'cards' : 'table';
            historyRoot.classList.toggle('sv-history-root-cards', currentView === 'cards');
            btnViewTable.classList.toggle('active', currentView === 'table');
            btnViewCards.classList.toggle('active', currentView === 'cards');
        }
        loadHistory(1);
    }

    btnScopeActive.addEventListener('click', () => setScope('active'));
    btnScopeRecycle.addEventListener('click', () => setScope('recycle'));

    document.getElementById('historyBody').addEventListener('click', (e) => {
        const restoreBtn = e.target.closest('.btn-recycle-restore');
        if (restoreBtn && restoreBtn.dataset.recordId) {
            restoreRecycledRecord(restoreBtn.dataset.recordId);
            return;
        }
        const purgeBtn = e.target.closest('.btn-recycle-purge');
        if (purgeBtn && purgeBtn.dataset.recordId) {
            purgeRecycledRecord(purgeBtn.dataset.recordId);
        }
    });

    // 彻底清除 30 天前的回收站记录（保留策略兜底入口）
    btnPurgeRecycle.addEventListener('click', async () => {
        const ok = await SeedVR2.confirmAsync(
            tr('history.purge_confirm_title'),
            tr('history.purge_old_confirm'),
            { danger: true }
        );
        if (!ok) return;
        try {
            const res = await SeedVR2.api.delete('/api/system/history/recycle/purge?keep_days=30');
            SeedVR2.toast(tr('history.purged') + ' ' + ((res && res.purged) || 0), 'success');
            loadRecycle(1);
        } catch (err) {
            SeedVR2.toast(tr('history.purge_failed') + ': ' + err.message, 'error');
        }
    });

    // ===== D5 收尾：全局 SSE progress → 进行中记录自动刷新 =====
    // 事件由 components/sse.js 的全局 /api/sse/events 监听器转发为 sv:task-progress；
    // 进度事件频率高（每阶段/每帧），这里节流 3s 合并刷新；任务由活跃→结束立即补刷一次；
    // 回收站视图 / 页面不可见 / 用户已勾选记录（避免冲掉批量选择）时不刷。
    let _autoRefreshTimer = null;
    let _lastAutoRefreshAt = 0;
    let _wasTaskActive = false;
    let _autoRefreshPending = false;
    const AUTO_REFRESH_THROTTLE_MS = 3000;

    function _canAutoRefresh() {
        if (currentScope !== 'active') return false;
        if (document.querySelector('#historyBody .row-select:checked')) return false;
        return true;
    }

    function _scheduleHistoryAutoRefresh(active) {
        if (!_canAutoRefresh()) {
            _wasTaskActive = active;
            return;
        }
        if (document.hidden) {
            _autoRefreshPending = true;
            _wasTaskActive = active;
            return;
        }
        const ended = _wasTaskActive && !active;
        _wasTaskActive = active;
        if (ended) {
            if (_autoRefreshTimer) {
                clearTimeout(_autoRefreshTimer);
                _autoRefreshTimer = null;
            }
            _lastAutoRefreshAt = Date.now();
            loadHistory(currentPage);
            return;
        }
        if (!active || _autoRefreshTimer) return;
        const wait = Math.max(0, AUTO_REFRESH_THROTTLE_MS - (Date.now() - _lastAutoRefreshAt));
        _autoRefreshTimer = setTimeout(() => {
            _autoRefreshTimer = null;
            _lastAutoRefreshAt = Date.now();
            if (!document.hidden && _canAutoRefresh()) loadHistory(currentPage);
        }, wait);
    }

    document.addEventListener('sv:task-progress', (e) => {
        const data = (e && e.detail) || {};
        _scheduleHistoryAutoRefresh(!!data.is_active);
    });

    document.addEventListener('visibilitychange', () => {
        if (document.hidden || !_autoRefreshPending) return;
        _autoRefreshPending = false;
        if (_canAutoRefresh()) loadHistory(currentPage);
    });

    // 初始加载
    loadHistory(1);
});
