/* components/task-center.js — D8 任务中心：跨页任务角标 + 抽屉（轮询 /api/system/tasks/center） */
(function () {
    'use strict';
    const Core = window.SeedVR2Core = window.SeedVR2Core || {};
    const Components = window.SeedVR2Components = window.SeedVR2Components || {};

    function initTaskCenter() {
        const btn = document.getElementById('btnTaskCenter');
        const drawer = document.getElementById('taskCenterDrawer');
        const badge = document.getElementById('taskCenterBadge');
        const body = document.getElementById('taskCenterBody');
        const closeBtn = document.getElementById('btnTaskCenterClose');
        if (!btn || !drawer || !body) return;

        const t = Core.i18n.t;
        const escapeHtml = Core.dom.escapeHtml;

        const setOpen = (open) => {
            drawer.classList.toggle('sv-hidden', !open);
            btn.setAttribute('aria-expanded', open ? 'true' : 'false');
            if (open) refresh();
        };
        btn.addEventListener('click', () => setOpen(drawer.classList.contains('sv-hidden')));
        if (closeBtn) closeBtn.addEventListener('click', () => setOpen(false));
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && !drawer.classList.contains('sv-hidden')) setOpen(false);
        });
        document.addEventListener('click', (e) => {
            if (!drawer.classList.contains('sv-hidden') && !drawer.contains(e.target) && !btn.contains(e.target)) {
                setOpen(false);
            }
        });

        async function refresh() {
            try {
                const res = await Core.api.get('/api/system/tasks/center');
                const data = (res && res.data) || res || {};
                const active = data.active || [];
                const count = Number(data.active_count) || active.length;
                if (badge) {
                    badge.textContent = String(count);
                    badge.classList.toggle('sv-hidden', count <= 0);
                }
                if (drawer.classList.contains('sv-hidden')) return;
                if (!active.length) {
                    body.innerHTML = `<p class="sv-task-empty">${escapeHtml(t('history.no_records'))}</p>`;
                    return;
                }
                body.innerHTML = active.map((item) => {
                    const pct = Math.max(0, Math.min(100, Math.round(Number(item.progress) || 0)));
                    const label = item.current_file || item.task_id;
                    const countMeta = item.total ? ` · ${item.completed || 0}/${item.total}` : '';
                    return `<div class="sv-task-item" data-task-id="${escapeHtml(item.task_id)}" data-pct="${pct}">
                        <div class="sv-task-item-head"><span>${escapeHtml(label)}</span><span>${pct}%</span></div>
                        <div class="sv-task-item-meta">${escapeHtml(item.type)} · ${escapeHtml(item.status)}${countMeta}</div>
                        <div class="sv-task-item-bar"><span></span></div>
                    </div>`;
                }).join('');
                // CSSOM 写入进度条宽度（CSP 禁内联 style 属性）
                body.querySelectorAll('.sv-task-item').forEach((el) => {
                    const bar = el.querySelector('.sv-task-item-bar > span');
                    if (bar) bar.style.width = (el.dataset.pct || '0') + '%';
                });
            } catch (e) { /* 任务中心不可用不干扰主流程 */ }
        }

        refresh();
        setInterval(refresh, 4000);
    }

    Components.taskCenter = { initTaskCenter };
})();
